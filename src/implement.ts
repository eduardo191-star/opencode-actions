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
import { assertBranchWrites, assertWorkflowWrites, checkoutRemoteBranch, commitAll, configureIdentity, enableAgentPush, git, push, PushRejected, pushViaApi, state, withSkipCi } from "./git.js"
import { guardBranch } from "./git-guard.js"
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
    .normalize("NFD")
    // Accents come off before the rest is discarded, so "Documentación" keeps
    // "documentacion" instead of losing the letters entirely.
    .replace(/[\u0300-\u036f]/g, "")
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
  /** Extra instruction from the command that asked for this pass. */
  followUp?: string
  /** The branch and pull request, when they already exist (see `prepareWork`). */
  prepared?: PreparedWork
  /** What people already said on the issue. */
  discussion?: string
  /** The repository tree, so the agent does not start by listing it. */
  facts?: string
}

/**
 * Create or reuse the working branch, let the agent write the change, and open a
 * PR whose body is generated from the actual diff.
 *
 * Reuse is the point: `implement` on an issue twice must not produce two
 * branches. The existing branch is checked out by name on the base and the agent
 * works on top of it.
 */
export interface PreparedWork {
  base: string
  branch: string
  /** The open pull request for the branch, when one exists or could be opened. */
  pr: { number: number; url: string } | null
}

/**
 * Create the work branch and the draft pull request, before any agent runs.
 *
 * Copilot's flow is visible from the issue: a work branch, a draft pull
 * request, then commits landing on it. Doing it in the other order means the
 * issue sits untouched for the length of a run with nothing to point at — and a
 * run that fails or is cut short leaves no trace of what it was doing.
 */
export async function prepareWork(
  ctx: { github: GitHub; repo: RepoRef; config: BotConfig },
  options: ImplementOptions,
): Promise<PreparedWork | { rejected: string }> {
  const { github, repo, config } = ctx
  const base = await resolveBase(github, repo, config)
  const branch = workBranch(config, options.issueNumber, options.title)

  if (permission(config, "manage_branches") !== "allow") {
    return { rejected: "manage_branches is not allowed" }
  }
  assertBranchWrites(config, branch)

  let pr = await findPullForBranch(github, repo, branch)
  if (!pr) {
    await ensureBranchExists(github, repo, branch, base, config)
    pr = await openWorkPull(github, repo, branch, base, options)
  }
  return { base, branch, pr }
}

export async function implementIssue(ctx: {
  github: GitHub
  repo: RepoRef
  config: BotConfig
  workspace: string
  log: (message: string) => void
}, options: ImplementOptions, run: (prompt: string) => Promise<{ text: string; resultJson: any; model?: string; cost?: number }>) {
  const { github, repo, config } = ctx
  const work = options.prepared ?? (await prepareWork(ctx, options))
  if ("rejected" in work) return work
  const { base, branch } = work
  let existing = work.pr
  if (existing) ctx.log(`working on ${branch} via PR #${existing.number}`)
  else ctx.log(`working on ${branch}; no pull request could be opened`)

  // Work on the branch the pull request points at, not on the default branch the
  // runner checked out. The ref is fetched by name (not FETCH_HEAD, which can
  // still hold another branch after a failed fetch) so the tree this pass reads
  // is this issue's work and nothing else's. If it cannot be read, the pass
  // stops instead of committing another branch's files under this issue.
  //
  // The credential is configured first: the workflow checks out with
  // `persist-credentials: false`, so a fetch before this reads the remote
  // anonymously and fails even though the branch is there.
  await configureIdentity(ctx.workspace, config)
  await enableAgentPush(ctx.workspace)
  if (!(await checkoutRemoteBranch(ctx.workspace, branch))) {
    throw new Error(`could not read ${branch} from origin; refusing to build this pass on another branch's tree`)
  }

  // The baseline for "what did this pass change" is where the branch was when the
  // pass started — not the default branch. Collapsing against `base` runs
  // `git reset --soft main` on a work branch, which unwinds the seed commit and
  // every commit from an earlier pass: the push then needs a force, and the work
  // the branch already carried disappears from it. That is the mechanism behind
  // "the bot deletes the commits when it finishes".
  const startSha = await git(ctx.workspace, ["rev-parse", "HEAD"]).then((r) => r.stdout.trim()).catch(() => "")

  const prompt = implementPrompt(options, branch, base, existing ? existing.number : null)

  // The pass owns its delivery: the agent commits and pushes the work it wrote,
  // and the bot only fills in the pull request. That is one agent per pass. The
  // old shape ran a second agent on the first one's leftovers, so the branch
  // carried files neither pass had a reason to write and the commit was billed
  // twice.
  // Hooks and a PATH guard: the agent is told to stay on this branch, and this
  // makes it true even when the model reaches for `checkout` or `push main`.
  await guardBranch(ctx.workspace, branch)
  const previousBranch = process.env.OPENCODE_WORK_BRANCH
  process.env.OPENCODE_WORK_BRANCH = branch
  let result: Awaited<ReturnType<typeof run>>
  try {
    result = await run(prompt)
  } finally {
    if (previousBranch === undefined) delete process.env.OPENCODE_WORK_BRANCH
    else process.env.OPENCODE_WORK_BRANCH = previousBranch
  }

  // `state`, not `collectWork`: collapsing the agent's commits would rewind and
  // re-commit history it has already pushed, and the push that followed would be
  // rejected as a non-fast-forward. The only thing the bot commits here is what
  // the agent forgot to commit, so nothing is lost when it forgets.
  const tree = await state(ctx.workspace)
  const head = await git(ctx.workspace, ["rev-parse", "HEAD"])
    .then((result) => result.stdout.trim())
    .catch(() => startSha)
  const moved = Boolean(head) && head !== startSha

  if (!moved && !tree.dirty) {
    return { unchanged: true, branch, pr: existing ? existing.number : null, text: result.text }
  }

  let commit: { sha: string } | null = null
  if (tree.dirty) {
    ctx.log(`${tree.changedFiles.length} file${tree.changedFiles.length === 1 ? "" : "s"} left uncommitted; committing them so the work is not lost`)
    commit = await commitAll(ctx.workspace, `${result.resultJson?.commit_message ?? `feat: address #${options.issueNumber}`}\n\n${issueTrailer(options.issueNumber)}`, config)
    if (!commit && !moved) return { unchanged: true, branch, pr: existing ? existing.number : null }
  }
  assertWorkflowWrites(config, tree.changedFiles)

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

/**
 * The branch work starts from.
 *
 * `bot.base_branch` is a preference, not a fact: an explicit value wins, because
 * a repository may want every bot branch cut from `develop`. Without one, the
 * answer comes from GitHub — assuming `main` broke on every repository whose
 * default is `master`, with a 404 on a ref that was never going to exist.
 */
export async function resolveBase(github: GitHub, repo: RepoRef, config: BotConfig): Promise<string> {
  const configured = botLayer(config).base_branch
  if (configured) return configured
  const repository = await github.getRepository(repo).catch(() => null)
  return repository?.default_branch ?? "main"
}

/**
 * Create the branch from the base, if it is not there yet.
 *
 * Split from `ensureBranch` because the PR has to point at a real ref: the
 * commit that fills it comes later, from the agent.
 */
async function ensureBranchExists(github: GitHub, repo: RepoRef, branch: string, base: string, config: BotConfig) {
  const existing = await github.getRef(repo, branch).catch(() => null)
  const head = await github.getRef(repo, base).catch(() => null)
  if (!head) return existing?.object.sha ?? null

  // An earlier version of this flow created the branch *at* the base, so a
  // branch can exist with nothing on it. That branch cannot carry a pull
  // request either, and returning early here would leave the issue with a
  // branch and no place to look at it — the exact failure the seeding fixes.
  if (existing) {
    const ahead = await github
      .compare(repo, base, branch)
      .then((result) => result.ahead_by > 0)
      .catch(() => true)
    if (ahead) return existing.object.sha
  }

  // The branch starts at a commit of its own, not at the base.
  //
  // GitHub will not open a pull request whose head has no commits beyond the
  // base — "No commits between …" — and the whole point of preparing the branch
  // first is that the draft pull request exists while the agent works. The
  // commit is empty, so it changes nothing to review and the first real commit
  // sits on top of it.
  //
  // The `tree` is the **tree** of the base commit, not the commit itself: an
  // earlier version passed the commit sha here, GitHub answered 422 "Tree SHA is
  // not a tree object", the catch swallowed it, the branch stayed at the base and
  // every pull request for it failed with "No commits between …". That is the bug
  // behind "the bot cannot create pull requests".
  const baseCommit = await github
    .getCommit(repo, head.object.sha)
    .catch((error: unknown) => {
      console.error(`could not read the base commit ${head.object.sha.slice(0, 7)}: ${(error as Error)?.message ?? error}`)
      return null
    })
  // `/commits/{sha}` nests the tree under `commit`; `git/commits` returns it at
  // the top level. Reading only the top-level field is why every seed was null
  // and every new branch started level with its base, with no pull request.
  const baseTree = baseCommit?.commit?.tree?.sha ?? baseCommit?.tree?.sha
  const seeded = baseTree
    ? await github
        .createCommit(repo, {
          message: withSkipCi(
            `chore: start work on ${branch}\n\n${issueTrailer(issueFromText(branch) ?? 0)}`.trim(),
            botLayer(config).ci_on_bot_commits === true,
          ),
          tree: baseTree,
          parents: [head.object.sha],
        })
        .catch((error: unknown) => {
          // A failed seed is the reason no pull request can be opened, so it is
          // said out loud rather than returned as null and lost.
          console.error(`could not seed ${branch}: ${(error as Error)?.message ?? error}`)
          return null
        })
    : null

  const sha = seeded?.sha ?? head.object.sha
  if (existing) {
    // Move the empty branch onto the seeded commit rather than recreating it.
    // A silent `null` here is how a branch stayed at the base with the seed
    // already created: the PR then answered "No commits between …" and nobody
    // could see why. One retry covers the momentary race; after that the error
    // is said out loud and surfaced, because the PR cannot open without it.
    let moved = await github.updateRef(repo, branch, sha).catch(() => null)
    if (!moved) {
      await new Promise((resolve) => setTimeout(resolve, 1500))
      moved = await github.updateRef(repo, branch, sha).catch(() => null)
    }
    if (!moved) console.error(`could not move ${branch} onto the seed commit ${sha.slice(0, 7)}; pull requests for it will report "No commits between ${base} and ${branch}"`)
    return moved ? sha : null
  }
  const made = await github.createRef(repo, branch, sha).catch((error: unknown) => {
    console.error(`could not create ${branch}: ${(error as Error)?.message ?? error}`)
    return null
  })
  return made ? sha : null
}

/**
 * The draft pull request an issue starts with.
 *
 * A draft, because the work is not ready: it runs none of the repository's
 * workflows and it stays out of the review queue until the agent has committed
 * something worth reading. The description says where it is going; the first
 * commit rewrites it from the diff.
 */
async function openWorkPull(
  github: GitHub,
  repo: RepoRef,
  branch: string,
  base: string,
  options: ImplementOptions,
) {
  if ((await github.getRef(repo, branch).catch(() => null)) === null) return null
  try {
    const pull = await github.createPull(repo, {
      title: options.title.slice(0, 200),
      head: branch,
      base,
      body: [
        `Closes #${options.issueNumber}`,
        "",
        `Working on this in a separate branch. Commits land here; the description is rewritten from the diff once there is one.`,
        options.followUp ? `\n### This pass\n\n${options.followUp}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
      draft: true,
    })
    return { number: pull.number, url: pull.html_url }
  } catch (error: any) {
    // An existing open PR for the same head is not an error, it is the state we
    // wanted; anything else is logged and the run continues without one.
    const reopened = await findPullForBranch(github, repo, branch)
    if (reopened) return reopened
    // A brand-new branch is level with its base until the agent commits, and
    // GitHub rejects a pull request for it with "No commits between …". That is
    // the expected state before the first pass, not a failure, so it must not
    // print a scary error at the top of every run.
    if (/No commits between/i.test(String(error?.message ?? ""))) return null
    console.error(`could not open a pull request for ${branch}: ${error?.message ?? error}`)
    return null
  }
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
export async function ensureBranch(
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
    //
    // Fetched without `--depth`: a shallow fetch of the branch has no history in
    // common with the local commits, and `rebase` then cannot find a merge base
    // and refuses. The branch is small — it is one issue's work.
    const fetched = await git(workspace, ["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`])
    if (fetched.code === 0) {
      const tip = `refs/remotes/origin/${branch}`
      // The commit just made is the change; the branch is the ground it lands on.
      // A conflict is between two people's edits to the same lines, and in that
      // case this change is the newer intent, so it wins the hunk: `-X theirs`
      // during a rebase means "the commit being replayed", which is ours.
      let rebased = await git(workspace, ["rebase", tip])
      if (rebased.code !== 0) {
        await git(workspace, ["rebase", "--abort"]).catch(() => null)
        rebased = await git(workspace, ["rebase", "-X", "theirs", tip])
      }
      if (rebased.code !== 0) {
        // Leave the branch alone rather than force a tree over it. The push below
        // then fails with "non-fast-forward", which is true and recoverable;
        // pretending to succeed would have deleted the other work.
        await git(workspace, ["rebase", "--abort"]).catch(() => null)
        console.error(`could not rebase onto ${branch}: ${rebased.stderr.trim().split("\n").slice(-3).join(" ")}`)
      }
    }
    await git(workspace, ["checkout", "-B", branch]).catch(() => null)
  } else {
    // A base that cannot be read is reported at the push, where the message is
    // about the branch. Throwing here loses the commit that was already made.
    const head = await github.getRef(repo, base).catch(() => null)
    if (head) await github.createRef(repo, branch, head.object.sha).catch(() => null)
    await git(workspace, ["checkout", "-B", branch]).catch(() => null)
  }

  try {
    await push(workspace, branch, config)
  } catch (error) {
    // A rejected push is not the end of the work: the commit is local, and the
    // contents API can land what `git push` cannot — a workflow file, when the
    // remote URL carries the checkout's token rather than the app's. Throwing here
    // is how a finished change used to vanish when the runner was recycled.
    if (!(error instanceof PushRejected)) throw error
    const rescued = await pushViaApi(workspace, branch, github, repo, config)
    if (!rescued) {
      console.error(`push of ${branch} rejected and the API rescue could not land it: ${error.detail.split("\n")[0]}`)
      throw error
    }
    console.log(`push of ${branch} was rejected; the commit landed through the API as ${rescued.sha.slice(0, 7)}`)
  }
}

/**
 * The pull request body, written from the change rather than from the issue.
 *
 * It has to say three things a reviewer needs before opening the diff: which
 * issue it closes, what the change actually does, and what was verified. The
 * issue's own text is not repeated — it is one click away and would go stale the
 * moment the implementation differs from what was asked.
 */
function pullBody(options: ImplementOptions, json: any, text: string) {
  const summary = String(json?.summary ?? text ?? "").trim()
  const changes = Array.isArray(json?.changes) && json.changes.length
    ? json.changes.map((change: string) => `- ${String(change).trim()}`).join("\n")
    : ""
  const tests = json?.tests ? `\n### Verification\n\n${json.tests}\n` : ""
  const followUp = options.followUp ? `\n### This pass\n\n${options.followUp}\n` : ""

  return [
    `Closes #${options.issueNumber}`,
    "",
    summary || `Implements #${options.issueNumber}.`,
    followUp,
    changes ? `\n### What changed\n\n${changes}` : "",
    tests,
    "\n---\nWritten from the diff by the bot. Comment on the branch or ask for another pass and this description is rewritten to match.",
  ]
    .filter(Boolean)
    .join("\n")
}

export function implementPrompt(options: ImplementOptions, branch: string, base: string, prNumber: number | null) {
  return `# Task: implement issue #${options.issueNumber}

Branch: \`${branch}\` (already checked out; the base is \`${base}\`)
${prNumber ? `Pull request: #${prNumber} (open — this is another pass on the same work)` : ""}
${options.followUp ? `## This pass was asked for\n\n${options.followUp}` : ""}

## Issue

**${options.title}**

${options.body.slice(0, 8000)}
${options.discussion ? `\n### Discussion\n\n${options.discussion.slice(0, 4000)}\n` : ""}${options.facts ? `\n### Repository\n\n${options.facts}\n` : ""}

## Delivering the change

Commit the files this task changed and push the branch yourself:

\`\`\`sh
git add <the files you changed>
git commit -m "<what changed and why>"
git push origin HEAD
\`\`\`

The branch is already checked out and the credential is configured. Commit only
what this task touched — not build output, dependencies or editor state. Never
force-push and never touch another branch. If the push is refused, put the reason
in \`summary\` instead of retrying.

## Result

\`\`\`json
{
  "fixable": "boolean",
  "summary": "string",
  "pr_title": "string",
  "commit_message": "string",
  "changes": ["string"],
  "tests": "string"
}
\`\`\``
}
