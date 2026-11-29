import { execFile } from "node:child_process"
import { promisify } from "node:util"
import type { BotConfig } from "./config.js"
import { bot, permission } from "./config.js"

const exec = promisify(execFile)

export interface GitResult {
  stdout: string
  stderr: string
  code: number
}

export async function git(cwd: string, args: string[]): Promise<GitResult> {
  try {
    const { stdout, stderr } = await exec("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 })
    return { stdout, stderr, code: 0 }
  } catch (error: any) {
    return { stdout: error.stdout ?? "", stderr: error.stderr ?? String(error), code: error.code ?? 1 }
  }
}

export interface GitState {
  branch: string
  sha: string
  dirty: boolean
  changedFiles: string[]
  ahead: number
}

export async function state(cwd: string): Promise<GitState> {
  const [branch, sha, status] = await Promise.all([
    git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
    git(cwd, ["rev-parse", "HEAD"]),
    git(cwd, ["status", "--porcelain"]),
  ])
  const changedFiles = status.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(3).trim())
  return {
    branch: branch.stdout.trim(),
    sha: sha.stdout.trim(),
    dirty: changedFiles.length > 0,
    changedFiles,
    ahead: 0,
  }
}

export class PermissionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PermissionError"
  }
}

/** Refuse to write workflow files unless the config allows it. */
export function assertWorkflowWrites(config: BotConfig, files: string[]) {
  const allowed = permission(config, "edit_workflows") === "allow"
  if (allowed) return
  const workflows = files.filter((file) => file.startsWith(".github/workflows/") || /\/.github\/workflows\//.test(file))
  if (workflows.length) {
    throw new PermissionError(
      `Refusing to modify workflow files (${workflows.join(", ")}): set bot.permissions.edit_workflows to "allow".`,
    )
  }
}

/** Refuse to push to a protected or default branch unless allowed. */
export function assertBranchWrites(config: BotConfig, branch: string) {
  const cfg = bot(config)
  const protectedPatterns = cfg.protected_branches ?? ["main", "master"]
  const isProtected = protectedPatterns.some((pattern) => globMatch(pattern, branch))
  const isDefault = branch === (cfg.base_branch ?? "main")
  if (isProtected || isDefault) {
    if (permission(config, "push_default_branch") !== "allow") {
      throw new PermissionError(
        `Refusing to write to protected branch "${branch}": set bot.permissions.push_default_branch to "allow".`,
      )
    }
  }
}

export function assertFileCount(config: BotConfig, files: string[], limit?: number) {
  const max = limit ?? bot(config).autofix?.max_files ?? 10
  if (files.length > max) {
    throw new PermissionError(`Refusing to change ${files.length} files (limit ${max}); narrow the task.`)
  }
}

function globMatch(pattern: string, value: string) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")
  return new RegExp(`^${escaped}$`).test(value)
}

export async function configureIdentity(cwd: string, config: BotConfig) {
  const cfg = bot(config)
  const name = cfg.name ?? "opencode"
  await git(cwd, ["config", "user.name", `${name}[bot]`])
  await git(cwd, ["config", "user.email", `${name}-bot@users.noreply.github.com`])
}

export async function commitAll(cwd: string, message: string, config: BotConfig) {
  const owner = await state(cwd)
  if (!owner.dirty) return null
  assertWorkflowWrites(config, owner.changedFiles)
  await configureIdentity(cwd, config)
  const trailer = bot(config).commit_trailer
  const full = trailer ? `${message}\n\n${trailer}` : message
  await git(cwd, ["add", "-A"])
  const result = await git(cwd, ["commit", "-m", full])
  if (result.code !== 0) throw new Error(`git commit failed: ${result.stderr}`)
  const sha = await git(cwd, ["rev-parse", "HEAD"])
  return { sha: sha.stdout.trim(), files: owner.changedFiles }
}

/**
 * Push with the token embedded in the remote URL. Actions exposes the token
 * through an env var so it never lands in the process list.
 */
export async function push(cwd: string, branch: string, config: BotConfig, options: { force?: boolean } = {}) {
  assertBranchWrites(config, branch)
  if (options.force && permission(config, "force_push") !== "allow") {
    throw new PermissionError(`Refusing to force-push: set bot.permissions.force_push to "allow".`)
  }
  const token = process.env.GITHUB_TOKEN
  const repo = process.env.GITHUB_REPOSITORY
  if (!token || !repo) throw new Error("GITHUB_TOKEN and GITHUB_REPOSITORY are required to push")

  const url = `https://x-access-token:${token}@github.com/${repo}.git`
  const args = ["push", url, `HEAD:refs/heads/${branch}`]
  if (options.force) args.splice(1, 0, "--force-with-lease")
  const result = await git(cwd, args)
  if (result.code !== 0) {
    // Never echo the URL, which contains the token.
    throw new Error(`git push failed: ${sanitize(result.stderr, token)}`)
  }
  return true
}

export function sanitize(text: string, secret: string) {
  return text.split(secret).join("***")
}

export async function diffForPR(cwd: string, base: string) {
  const result = await git(cwd, ["diff", "--stat", `${base}...HEAD`])
  return result.stdout
}

export async function changedFilesSince(cwd: string, base: string) {
  const result = await git(cwd, ["diff", "--name-only", `${base}...HEAD`])
  return result.stdout.split("\n").filter(Boolean)
}
