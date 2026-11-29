/**
 * The Copilot workflow: an issue becomes a working branch and a pull request
 * that keeps being edited until it is merged.
 *
 * The shape matters. Copilot's value is not that it writes a patch once; it is
 * that the patch lives on a branch where the author can ask for another pass,
 * commit to it, and merge it when it is right. This module keeps that state in
 * the pull request itself rather than in the runner, because a run is over in
 * minutes and the conversation is not.
 *
 * Everything here is opt-in through permissions: creating a branch needs
 * `manage_branches`, editing a PR needs `manage_pull_requests`, merging needs
 * `merge_pull_requests` (or `merge_protected` on a protected base).
 */

import { compileConfig } from "./compile.js"
import { bot as botLayer, feature, permission, type BotConfig } from "./config.js"
import { assertBranchWrites, assertWorkflowWrites, commitAll, git, push, state } from "./git.js"
import type { GitHub, RepoRef } from "./github.js"

export interface WorkBranch {
  /** Branch name derived from the issue, stable across runs. */
  branch: string
  /** The pull request, when one is already open for the branch. */
  pr: number | null
}

/**
 * A branch name that identifies the issue and survives a second run.
 *
 * Stable matters: a follow-up command must commit onto the *same* branch, or
 * the author ends up with four pull requests for one issue. The issue number is
 * the only part that cannot change, so it leads.
 */
export function workBranch(config: BotConfig, issueNumber: number, title: string): string {
  const prefix = botLayer(config).work_branch_prefix ?? "opencode/"
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "")
  return `${prefix}issue-${issueNumber}${slug ? `-${slug}` : ""}`
}

/**
 * The commit trailer that ties a branch back to its issue.
 *
 * Used instead of a runner-side store: the branch and the PR are durable, the
 * runner is not. It is also how a later run finds the issue without being told.
 */
export function issueTrailer(issueNumber: number): string {
  return `Refs #${issueNumber}`
}

/** Extract the issue a branch or PR belongs to, from a name or a trailer. */
export function issueFromText(text: string): number | null {
  const byName = /issue-(\d+)/.exec(text)
  if (byName) return Number(byName[1])
  const byRef = /\b(?:refs|closes|fixes|resolves)\s+#(\d+)/i.exec(text)
  return byRef ? Number(byRef[1]) : null
}

export interface ImplementOptions {
  issueNumber: number
  title: string
  body: string
  /** Run id or comment id, so a reply can be posted where the request was made. */
  requestId?: number
}

/**
 * Create or reuse the working branch, let the agent write the change, and open a
 * PR whose body is generated from the actual diff.
 *
 * Reuse is the point: `implement` on an issue twice must not produce two
 * branches. The existing branch is checked out by name on the base and the agent
 * works on top of it.
 */
export async function implementIssue(ctx: {
  github: GitHub
  repo: RepoRef
  config: BotConfig
  workspace: string
  log: (message: string) => void
}, options: ImplementOptions, run: (prompt: string) => Promise<{ text: string; resultJson: any; model?: string; cost?: number }>) {
  const { github, repo, config } = ctx
  const base = botLayer(config).base_branch ?? "main"
  const branch = workBranch(config, options.issueNumber, options.title)

  if (permission(config, "manage_branches") !== "allow") {
    return { rejected: "manage_branches is not allowed" }
  }
  assertBranchWrites(config, branch)

  const existing = await findPullForBranch(github, repo, branch)
  const prompt = implementPrompt(options, branch, base, existing ? existing.number : null)
  const result = await run(prompt)

  const current = await state(ctx.workspace)
  if (!current.dirty) {
    return { unchanged: true, branch, pr: existing ? existing.number : null, text: result.text }
  }
  assertWorkflowWrites(config, current.changedFiles)

  // The commit message carries the issue, so a later run can find it again
  // without being told which issue the branch belongs to.
  const commit = await commitAll(ctx.workspace, `${result.resultJson?.commit_message ?? `feat: address #${options.issueNumber}`}\n\n${issueTrailer(options.issueNumber)}`, config)
  if (!commit) return { unchanged: true, branch }

  await ensureBranch(github, repo, branch, base, ctx.workspace, config)

  const body = pullBody(options, result.resultJson, result.text)
  if (existing) {
    // A follow-up pass edits the same PR: the description describes the diff as
    // it is now, and the title follows the change rather than the first draft.
    if (permission(config, "manage_pull_requests") === "allow") {
      await github.updatePull(repo, existing.number, {
        body,
        title: (result.resultJson?.pr_title ?? options.title).slice(0, 200),
      })
    }
    return { branch, pr: existing.number, updated: true, model: result.model, cost: result.cost }
  }

  // Draft on purpose. Opening a pull request fires `pull_request`, so a ready
  // one would start every workflow the repository has for its own branches —
  // before anyone has read the change. A draft runs none of them, keeps the
  // branch out of everyone's review queue, and `bot.ci_on_bot_commits` or a
  // maintainer marking it ready is what turns CI on.
  const pull = await github.createPull(repo, {
    title: (result.resultJson?.pr_title ?? options.title).slice(0, 200),
    head: branch,
    base,
    body,
    draft: true,
  })
  ctx.log(`opened PR #${pull.number} for #${options.issueNumber}`)

  if (permission(config, "comment") === "allow" && options.requestId) {
    await github
      .comment(repo, options.issueNumber, `Working on this in #${pull.number}, on branch \`${branch}\`.`)
      .catch(() => {})
  }
  return { branch, pr: pull.number, model: result.model, cost: result.cost }
}

/** The PR a branch already has open, if any. */
export async function findPullForBranch(github: GitHub, repo: RepoRef, branch: string) {
  const pulls = await github.paginate<any>(
    `/repos/${repo.owner}/${repo.repo}/pulls?state=open&head=${repo.owner}:${branch}&per_page=10`,
    1,
  )
  const first = pulls[0]
  return first ? { number: first.number, url: first.html_url } : null
}

/**
 * Check the branch out locally and push the commit that is already staged.
 *
 * The branch may exist from a previous run, in which case it is fetched rather
 * than recreated: recreating at the base would discard the earlier work.
 */
async function ensureBranch(
  github: GitHub,
  repo: RepoRef,
  branch: string,
  base: string,
  workspace: string,
  config: BotConfig,
) {
  const exists = await github.getRef(repo, branch).catch(() => null)
  if (exists) {
    // A previous pass left work here. Rebasing onto it keeps that work; resetting
    // to the base would throw it away and make the second run a regression.
    await git(workspace, ["fetch", "origin", branch, "--depth", "1"]).catch(() => null)
    await git(workspace, ["rebase", "FETCH_HEAD"]).catch(async () => {
      await git(workspace, ["rebase", "--abort"]).catch(() => null)
      await git(workspace, ["reset", "--soft", "FETCH_HEAD"]).catch(() => null)
      await commitAll(workspace, `chore: reapply on ${branch}`, config)
    })
    await git(workspace, ["checkout", "-B", branch]).catch(() => null)
  } else {
    const head = await github.getRef(repo, base)
    await github.createRef(repo, branch, head.object.sha).catch(() => null)
    await git(workspace, ["checkout", "-B", branch]).catch(() => null)
  }

  await push(workspace, branch, config)
}

function pullBody(options: ImplementOptions, json: any, text: string) {
  const summary = json?.summary ?? text.trim()
  const changes = Array.isArray(json?.changes) && json.changes.length ? json.changes.map((c: string) => `- ${c}`).join("\n") : ""
  const tests = json?.tests ? `\n## Tests\n\n${json.tests}\n` : ""
  return [
    `Closes #${options.issueNumber}`,
    "",
    summary || `Implements #${options.issueNumber}.`,
    changes ? `\n## What changed\n\n${changes}` : "",
    tests,
    "\n---\nGenerated by the bot from the issue. Push to this branch, or ask for another pass, and the description is rewritten from the diff.",
  ]
    .filter(Boolean)
    .join("\n")
}

function implementPrompt(options: ImplementOptions, branch: string, base: string, prNumber: number | null) {
  return `# Task: implement issue #${options.issueNumber}

Branch: \`${branch}\` (already checked out; the base is \`${base}\`)
${prNumber ? `Pull request: #${prNumber} (open — this is another pass on the same work)` : ""}

## Issue

**${options.title}**

${options.body.slice(0, 8000)}

## What to do

1. Read the code this issue is about before changing anything. If the issue is
   wrong or already fixed, say so and change nothing.
2. Make the smallest change that resolves it. Follow the existing style; do not
   reformat unrelated code.
3. Run the project's tests or build if one exists and the issue affects it.

## Output

Reply with JSON only:

\`\`\`json
{
  "fixable": true,
  "summary": "two or three sentences on what the issue was and what you changed",
  "pr_title": "a pull request title in conventional-commits form",
  "commit_message": "the commit subject line",
  "changes": ["src/file.ts: what changed and why"],
  "tests": "what you ran and what it said, or an explanation of why nothing could be run"
}
\`\`\`

If the issue cannot be resolved without a decision only a person can make, set
"fixable": false and put the question in "summary".`
}
