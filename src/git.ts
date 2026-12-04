import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import type { BotConfig } from "./config.js"
import { bot, permission } from "./config.js"

const exec = promisify(execFile)

export interface GitResult {
  stdout: string
  stderr: string
  code: number
}

/**
 * Git, with the two guards a runner needs.
 *
 * A credential prompt is the worst failure mode here: the job has no terminal,
 * so git waits for an answer that cannot arrive until the six-hour limit kills
 * the workflow. `GIT_TERMINAL_PROMPT=0` turns that hang into an error message.
 *
 * A timeout is the second: a network operation can stall far past the point
 * where retrying would help, and a run that is visibly failed is better than one
 * that looks busy for hours.
 */
export async function git(
  cwd: string,
  args: string[],
  options: { timeoutMs?: number } = {},
): Promise<GitResult> {
  try {
    const { stdout, stderr } = await exec("git", args, {
      cwd,
      maxBuffer: 64 * 1024 * 1024,
      timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        // An editor or a pager would wait on stdin, which a runner never provides.
        GIT_EDITOR: "true",
        GIT_PAGER: "cat",
        GIT_ASKPASS: "true",
        // No background maintenance mid-run: it holds locks the next step wants.
        GIT_OPTIONAL_LOCKS: "0",
      },
    })
    return { stdout, stderr, code: 0 }
  } catch (error: any) {
    const timedOut = error?.killed === true || error?.signal === "SIGTERM"
    return {
      stdout: error.stdout ?? "",
      stderr: timedOut ? `git ${args[0]} timed out after ${options.timeoutMs ?? GIT_TIMEOUT_MS}ms` : (error.stderr ?? String(error)),
      code: error.code ?? 1,
    }
  }
}

/** Long enough for a full clone on a slow link, short enough to fail loudly. */
const GIT_TIMEOUT_MS = 10 * 60 * 1000

export interface GitState {
  branch: string
  sha: string
  dirty: boolean
  changedFiles: string[]
  ahead: number
}

/**
 * Put the working tree on the branch of the pull request being discussed.
 *
 * A comment on a pull request is a comment on *that* code. GitHub does not send
 * a `pull_request` object with an `issue_comment` delivery, so the checkout falls
 * back to the default branch: the bot would read `master`, edit it, and push a
 * change nobody asked for onto a branch that is not the pull request's. The
 * checkout is corrected here, in the workspace, before any prompt is built.
 *
 * Returns the branch it switched to, or `null` when the checkout was already
 * right or the branch is missing.
 */
export async function checkoutPullBranch(cwd: string, repository: string, branch: string): Promise<string | null> {
  if (!branch) return null
  const current = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])
  if (current.stdout.trim() === branch) return branch

  // `refs/pull/<n>/head` is not needed: the branch name from the API is enough,
  // and it also covers a fork whose head lives in another repository.
  const remote = await git(cwd, ["remote", "get-url", "origin"])
  if (!remote.stdout.includes(repository)) return null

  const fetched = await git(cwd, ["fetch", "origin", `${branch}:refs/remotes/origin/${branch}`, "--depth", "1"])
  if (fetched.code !== 0) return null

  const checked = await git(cwd, ["checkout", "-B", branch, `origin/${branch}`])
  return checked.code === 0 ? branch : null
}

export async function state(cwd: string): Promise<GitState> {
  const [branch, sha, status, ignored] = await Promise.all([
    git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
    git(cwd, ["rev-parse", "HEAD"]),
    git(cwd, ["status", "--porcelain"]),
    // Generated files that a repository does not ignore — a `__pycache__`, an
    // editor swap file, a build output — would otherwise be committed by `git
    // add -A` and open a pull request that carries them.
    git(cwd, ["status", "--porcelain", "--ignored=matching"]),
  ])
  const generated = new Set(
    ignored.stdout
      .split("\n")
      .filter((line) => line.startsWith("!! "))
      .map((line) => line.slice(3).trim()),
  )
  const changedFiles = status.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(3).trim())
    .filter((path) => !generated.has(path) && !isGeneratedArtifact(path))
  return {
    branch: branch.stdout.trim(),
    sha: sha.stdout.trim(),
    dirty: changedFiles.length > 0,
    changedFiles,
    ahead: 0,
  }
}

/**
 * Files no repository wants in a pull request, whatever its `.gitignore` says.
 *
 * A missing ignore rule is common in small repositories, and the cost is a
 * binary blob in a diff the bot opened. None of these is ever a source file.
 */
export function isGeneratedArtifact(path: string): boolean {
  return (
    /(^|\/)__pycache__(\/|$)/.test(path) ||
    /\.(pyc|pyo|class|o|a|so|dylib|dll|exe|lock\.tmp|swp|swo)$/i.test(path) ||
    /(^|\/)(node_modules|\.venv|venv|\.gradle|\.DS_Store)(\/|$)/.test(path)
  )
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

/**
 * Put the workspace on `branch`, exactly as the remote has it.
 *
 * `FETCH_HEAD` is a single slot shared by every fetch in the workspace. A fetch
 * that fails — the usual race just after `createRef`, before the new ref is
 * visible — leaves the *previous* branch's head there, and a `checkout -B <new>
 * FETCH_HEAD` then starts the new issue's branch from another issue's work. That
 * is how one branch ends up carrying a different issue's files. Fetching into an
 * explicit remote-tracking ref and checking that out has no such slot to go
 * stale; a failure returns false and the caller can refuse to continue.
 */
export async function checkoutRemoteBranch(cwd: string, branch: string): Promise<boolean> {
  // A ref created through the API can take a moment to appear to `git fetch`.
  // The ref is there — `createRef` answered — but the first fetch can come back
  // with "couldn't find remote ref". Retrying is what separates a race from a
  // missing branch, and the alternative was refusing a pass that had every right
  // to run.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const fetched = await git(cwd, ["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`, "--depth", "1"])
    if (fetched.code === 0) {
      const checked = await git(cwd, ["checkout", "-B", branch, `refs/remotes/origin/${branch}`])
      return checked.code === 0
    }
    if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)))
  }
  return false
}

/**
 * Let the agent push the commits it makes itself.
 *
 * The checkout sets `persist-credentials: false`, so `git push` from the agent's
 * own shell has no credential and would prompt — which never returns in CI. A
 * credential helper is used instead of a token in the remote URL: the token is
 * read from `GITHUB_TOKEN` at call time, so it cannot appear in `git remote -v`
 * or in anything the agent prints. `GIT_TERMINAL_PROMPT=0` (set for the child)
 * turns a missing token into an error instead of a hang.
 */
export async function enableAgentPush(cwd: string) {
  await git(cwd, [
    "config",
    "--local",
    "credential.helper",
    '!f() { echo username=x-access-token; echo "password=${GITHUB_TOKEN}"; }; f',
  ])
}

/**
 * The marker that keeps a bot commit from triggering the bot.
 *
 * Every commit made from a workflow is pushed with the workflow's token, and
 * GitHub does not start a new workflow run for an `GITHUB_TOKEN` push — but it
 * *does* start one when the run is dispatched by the app, and it always starts
 * one for a pull request branch. Without a marker, each commit the bot makes can
 * start the workflow that made it, and the repository spins.
 *
 * `[skip ci]` is GitHub's own opt-out and is respected by every workflow, which
 * is why it is used instead of a private convention: a repository with its own
 * CI gets the same protection without being told.
 */
export const SKIP_CI = "[skip ci]"

/** True when a commit is one the bot made, and so must not re-trigger it. */
export function isBotCommit(message: string): boolean {
  return message.includes(SKIP_CI)
}

/**
 * The marker goes on the subject line, which is what GitHub reads.
 *
 * It is not appended to a trailer and not placed on its own line: GitHub looks
 * at the message text, but a subject that ends in `[skip ci]` is also what a
 * person sees in `git log --oneline`, and that is the point — the history says
 * why nothing ran.
 */
export function withSkipCi(message: string, allowed = false): string {
  const subject = message.split("\n")[0] ?? message
  if (allowed || isBotCommit(subject)) return message
  return `${subject} ${SKIP_CI}${message.slice(subject.length)}`
}

/**
 * What the run left behind, as commits or as loose files.
 *
 * The agent is told not to commit, and the prompt says why, but a model can
 * still run `git commit` — and then `commitAll` sees a clean tree, returns null,
 * and the bot concludes nothing happened. The work exists, one commit back, and
 * is thrown away with the job. So a commit the run made counts as work: the
 * branch is rewound by its own commits and everything is committed again under
 * the bot's message, which is where the `[skip ci]` marker and the trailer
 * belong anyway.
 *
 * Returns the range that was collapsed, or null when the tree had no commits of
 * its own.
 */
export async function collapseAgentCommits(cwd: string, base: string, config: BotConfig): Promise<{ collapsed: number; files: string[] } | null> {
  const log = await git(cwd, ["rev-list", "--count", `${base}..HEAD`])
  const count = Number(log.stdout.trim() || "0")
  if (!Number.isFinite(count) || count <= 0) return null

  const changed = await git(cwd, ["diff", "--name-only", `${base}..HEAD`])
  const files = changed.stdout.split("\n").filter(Boolean).filter((file) => !isGeneratedArtifact(file))
  if (!files.length) return null

  // `--soft` keeps the tree exactly as it is and only moves the branch back, so
  // the net effect of those commits is staged as one change.
  //
  // `base` must be where this pass started. Rewinding to the *default branch*
  // here unwinds the seed commit and every commit an earlier pass left on the
  // work branch — the work vanishes from the branch and the push needs a force,
  // which is the "the bot deletes my commits" failure. Callers that have no
  // recorded start pass `null` and get no collapse at all, which loses nothing:
  // the commits are still there, and `commitAll` stages whatever is dirty.
  const reset = await git(cwd, ["reset", "--soft", base])
  if (reset.code !== 0) return null
  return { collapsed: count, files }
}

/**
 * The tree's work, whether the agent left it as files or as commits.
 *
 * Callers check `state().dirty` to decide whether anything happened, and that is
 * false after an agent that committed for itself. This collapses those commits
 * first, so the answer is about the change, not about how it was left.
 */
export async function collectWork(cwd: string, base: string | null, config: BotConfig) {
  if (base && (await isAncestor(cwd, base))) await collapseAgentCommits(cwd, base, config)
  return state(cwd)
}

/**
 * Whether `base` is an ancestor of HEAD.
 *
 * A sha that is not an ancestor — the default branch when the work branch has
 * moved past it, a typo, a sha from another clone — would be rewound to by the
 * collapse, taking the branch's own history with it. `merge-base --is-ancestor`
 * is the cheap check that makes the collapse impossible to destroy history.
 */
async function isAncestor(cwd: string, base: string): Promise<boolean> {
  const result = await git(cwd, ["merge-base", "--is-ancestor", base, "HEAD"])
  return result.code === 0
}

export async function commitAll(cwd: string, message: string, config: BotConfig) {
  const owner = await state(cwd)
  if (!owner.dirty) return null
  assertWorkflowWrites(config, owner.changedFiles)
  await configureIdentity(cwd, config)
  const trailer = bot(config).commit_trailer
  // The marker goes on the subject line, where GitHub reads it. A trailer is
  // still honoured, but it is not a reliable place to put `[skip ci]`.
  const first = withSkipCi(message, bot(config).ci_on_bot_commits === true)
  const full = trailer ? `${first}\n\n${trailer}` : first
  // `isGeneratedArtifact` filters what is reported; the pathspecs filter what is
  // actually staged. Both are needed: the first keeps the summary honest, the
  // second keeps the blob out of the commit.
  await git(cwd, [
    "add",
    "-A",
    "--",
    ".",
    ":!**/__pycache__/**",
    ":!**/*.pyc",
    ":!**/*.pyo",
    ":!**/node_modules/**",
    ":!**/.venv/**",
    ":!**/venv/**",
    ":!**/.gradle/**",
    ":!**/*.class",
    ":!**/*.o",
    ":!**/*.so",
    ":!**/*.dylib",
    ":!**/*.dll",
  ])
  // Nothing staged after the pathspecs (the only changes were artifacts) is not
  // a failed commit: it is a pass with nothing worth keeping, and it is reported
  // as such instead of as a crash.
  const staged = await git(cwd, ["diff", "--cached", "--name-only"])
  if (!staged.stdout.trim()) return null
  const result = await git(cwd, ["commit", "-m", full])
  if (result.code !== 0) throw new Error(`git commit failed: ${result.stderr}`)
  const sha = await git(cwd, ["rev-parse", "HEAD"])
  return { sha: sha.stdout.trim(), files: owner.changedFiles }
}

/**
 * Push with the token embedded in the remote URL. Actions exposes the token
 * through an env var so it never lands in the process list.
 *
 * The checkout's own credential has to be neutralised first:
 * `actions/checkout` with `persist-credentials` writes an
 * `http.https://github.com/.extraheader` into the local git config carrying the
 * **workflow** token, and that Authorization header wins over the token in the
 * URL. The push then runs as the workflow token, which can never touch
 * `.github/workflows/` no matter what the app is granted — the exact "the bot
 * refuses to push workflow files" report. Unsetting it makes the URL token (the
 * app installation token) the only credential git has.
 */
export async function push(cwd: string, branch: string, config: BotConfig, options: { force?: boolean } = {}) {
  assertBranchWrites(config, branch)
  if (options.force && permission(config, "force_push") !== "allow") {
    throw new PermissionError(`Refusing to force-push: set bot.permissions.force_push to "allow".`)
  }
  // `persist-credentials` is off where we generate the workflow, but a workflow
  // from another source may still have it on; unsetting is harmless when absent.
  await git(cwd, ["config", "--unset-all", "http.https://github.com/.extraheader"]).catch(() => null)
  const token = process.env.GITHUB_TOKEN
  const repo = process.env.GITHUB_REPOSITORY
  if (!token || !repo) throw new Error("GITHUB_TOKEN and GITHUB_REPOSITORY are required to push")

  const url = `https://x-access-token:${token}@github.com/${repo}.git`
  const args = ["push", url, `HEAD:refs/heads/${branch}`]
  if (options.force) args.splice(1, 0, "--force-with-lease")
  const result = await git(cwd, args, { timeoutMs: 2 * 60 * 1000 })
  if (result.code !== 0) {
    // Never echo the URL, which contains the token.
    const detail = sanitize(result.stderr, token)
    // A non-fast-forward is the one push failure with an instruction attached:
    // someone else wrote to the branch between the checkout and this push.
    // The workflow rejection is the one push failure that is a configuration
    // problem rather than a race, and GitHub's message names the permission but
    // not where to set it.
    if (/without `workflows` permission|workflows permission/i.test(detail)) {
      const files = [...detail.matchAll(/workflow `([^`]+)`/g)].map((match) => match[1])
      // Two very different causes, and the message has to say which.
      //
      // `workflows: write` is a **GitHub App** permission. It is not a key in a
      // workflow's `permissions:` block, where it makes GitHub fail to parse the
      // generated file — which is what this message used to tell people to do.
      //
      // The other cause is this run writing a workflow file at all: the default
      // token of a workflow cannot be granted that, so it is refused regardless
      // of the app's permissions. That is a task that should not touch `.github/`
      // and is reported as such.
      throw new PushRejected(
        `the app is not allowed to change workflow files (${files.length ? files.join(", ") : "a workflow file"}).\n` +
          `This is a GitHub App permission — not a key in the workflow's \`permissions:\` block, where it is invalid and stops the workflow from parsing.\n` +
          `  · The app needs "Workflows: Read and write": https://github.com/settings/apps/${process.env.OPENCODE_APP_SLUG ?? "opencode-actions-bot-new"}/permissions\n` +
          `  · The installation then has to be updated to accept it: https://github.com/settings/installations\n` +
          `  · If the app already has it, this change is the bot editing \`.github/workflows/\`, which it should not do during an issue; ask for the workflow change explicitly.`,
        branch,
      )
    }
    if (/non-fast-forward|fetch first|rejected/i.test(detail)) {
      throw new PushRejected(
        `${branch} moved while this run was working. Re-run the command to pick up the new commits.\n${detail}`,
        branch,
      )
    }
    throw new PushRejected(detail, branch)
  }
  return true
}

/**
 * A push that GitHub refused, carrying what it said.
 *
 * The caller needs the distinction: a rejection is sometimes recoverable by
 * another path (the contents API can land a commit a `git push` cannot), and
 * sometimes it is a race worth one rebase. A plain `Error` forced every caller to
 * parse the message again.
 */
export class PushRejected extends Error {
  constructor(
    readonly detail: string,
    readonly branch: string,
  ) {
    super(`git push rejected: ${branch} moved or was refused.\n${detail}`)
    this.name = "PushRejected"
  }
}

export function sanitize(text: string, secret: string) {
  return text.split(secret).join("***")
}

/**
 * Land the local commit through the API when `git push` was refused.
 *
 * A `git push` of a workflow file is refused for the **workflow token** — the one
 * the checkout embedded in the remote — even when the app's installation token has
 * `workflows: write`, because the credential used is the one in the URL, and
 * `actions/checkout` put its own there. The contents API has no such rule: an
 * installation token with `contents: write` and `workflows: write` can write the
 * same files through it.
 *
 * This is the recovery path for the failure that used to throw the whole run away:
 * the commit exists locally, the runner is about to be recycled, and "the work is
 * lost" was the observable result. One commit at a time — the local branch is
 * small, it is one task's work — and every file the commit touches is uploaded as
 * a blob, which keeps binary files intact through base64.
 */
export async function pushViaApi(
  cwd: string,
  branch: string,
  github: { createBlob: Function; createTree: Function; createCommit: Function; updateRef: Function; getRef: Function; getCommit: Function },
  repo: { owner: string; repo: string },
  config: BotConfig,
): Promise<{ sha: string } | null> {
  assertBranchWrites(config, branch)
  const head = await git(cwd, ["rev-parse", "HEAD"])
  const sha = head.stdout.trim()
  if (!/^[0-9a-f]{40}$/.test(sha)) return null

  // The commit's own parent. `HEAD~1` needs the parent object locally, and the
  // branch is often fetched `--depth 1`, which makes it unreadable — the rescue
  // then returned `null` and the run threw the whole change away. Reading the
  // parent from the commit header instead works on any depth: `rev-list
  // --parents -1 HEAD` names the commit and its parents from the objects git
  // already has, and the header carries the parent sha even when the object
  // itself is not present.
  const parentsLine = (await git(cwd, ["rev-list", "--parents", "-n", "1", "HEAD"]).catch(() => ({ stdout: "", code: 1 }))).stdout.trim()
  const parent = parentsLine.split(" ")[1] ?? ""
  if (!/^[0-9a-f]{40}$/.test(parent)) {
    console.error(`pushViaApi: cannot determine the parent of ${sha.slice(0, 7)}; the rescue needs it to place the commit`)
    return null
  }

  // Every file the commit changed, as blobs.
  const changed = (await git(cwd, ["diff-tree", "--no-commit-id", "--name-only", "-r", sha])).stdout.split("\n").filter(Boolean)
  if (!changed.length) return null
  assertWorkflowWrites(config, changed)

  const entries: { path: string; mode: string; type: string; sha: string }[] = []
  for (const file of changed) {
    const content = await readFile(join(cwd, file)).catch(() => null)
    if (!content) {
      // A deletion: the tree entry omits the path, which `base_tree` handles.
      continue
    }
    const blob = await github.createBlob(repo, content.toString("base64"), "base64")
    if (!blob?.sha) return null
    entries.push({ path: file, mode: "100644", type: "blob", sha: blob.sha })
  }

  const parentCommit = await github.getCommit(repo, parent)
  if (!parentCommit?.tree?.sha) return null
  const tree = await github.createTree(repo, { base_tree: parentCommit.tree.sha, tree: entries })
  if (!tree?.sha) return null

  const message = (await git(cwd, ["log", "-1", "--format=%B", sha])).stdout.trim()
  const created = await github.createCommit(repo, {
    message: message || "bot: apply the requested change",
    tree: tree.sha,
    parents: [parent],
  })
  if (!created?.sha) return null

  // The ref may have moved while the blobs were uploading; the commit is what
  // matters, and a fast-forward update is the honest result either way.
  const updated = await github.updateRef(repo, branch, created.sha)
  if (!updated) return null
  return { sha: created.sha }
}


export async function diffForPR(cwd: string, base: string) {
  const result = await git(cwd, ["diff", "--stat", `${base}...HEAD`])
  return result.stdout
}

export async function changedFilesSince(cwd: string, base: string) {
  const result = await git(cwd, ["diff", "--name-only", `${base}...HEAD`])
  return result.stdout.split("\n").filter(Boolean)
}
