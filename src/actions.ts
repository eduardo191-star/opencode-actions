import { readFile, writeFile, rm } from "node:fs/promises"
import { workRoot } from "./paths.js"
import { createTraceSink, nullSink, type TraceMeta } from "./trace.js"
import type { RunTrigger } from "./protocol.js"
import { nullLink, openLiveLink } from "./live.js"
import { traceAdapter } from "./trace-events.js"
import { join } from "node:path"
import type { BotConfig } from "./config.js"
import { bot, feature, permission } from "./config.js"
import { agentForMode, compileConfig, repoFacts, type TaskMode } from "./compile.js"
import { GitHub, repoFromEnv, type Issue, type PullFile, type PullRequest, type WorkflowRun } from "./github.js"
import { runOpencode, createRenderer, readResult, type RunResult } from "./runner.js"
import {
  autofixPrompt,
  commandPrompt,
  describePrompt,
  issuePrompt,
  reviewPrompt,
} from "./prompts.js"
import {
  autofixBody,
  commandReplyBody,
  diffDigest,
  errorBody,
  filesSummary,
  findingBody,
  issueTriageBody,
  reviewSummaryBody,
  severityRank,
  structuredReplyBody,
  type Finding,
  type ReviewResult,
} from "./format.js"
import { assertBranchWrites, assertWorkflowWrites, checkoutPullBranch, checkoutRemoteBranch, collectWork, commitAll, configureIdentity, enableAgentPush, git, isGeneratedArtifact, push, PushRejected, pushViaApi, sanitize, state } from "./git.js"
import { guardBranch } from "./git-guard.js"
import { helpText, canRun, parseInvocation, type ActorContext } from "./commands.js"
import { ensureBranch, findPullForBranch, implementIssue, issueFromText, prepareWork, resolveBase, workBranch, type PreparedWork } from "./implement.js"
import { closeLinkedIssues, commentMerge, mergeWithReason, react, REACTIONS, subjectFor } from "./signals.js"
import { reviewThreadPrompt, replyToReviewThread, threadContext, wantsFix } from "./review-thread.js"
import { parseOverrides, resolveModel, type RequestOverrides } from "./overrides.js"

export interface Context {
  github: GitHub
  repo: ReturnType<typeof repoFromEnv>
  config: BotConfig
  workspace: string
  log: (message: string) => void
}

// -------------------------------------------------------------------- review

export interface ReviewOptions {
  prNumber: number
  /** Post inline comments, or only the summary. */
  inline?: boolean
  /** Extra instruction from a command. */
  extra?: string
  /**
   * Answer even though the pull request is a draft.
   *
   * `bot.review.draft` turns this on for everyone. A `/review` command always
   * sets it: asking for a review is consent, and the filters are there to spare
   * runners from work nobody requested, not to refuse work that was.
   */
  requested?: boolean
  /** Model and reasoning named in the message, for this review only. */
  overrides?: RequestOverrides
}

export async function reviewPullRequest(ctx: Context, options: ReviewOptions) {
  const { github, repo, config } = ctx
  const pull = await github.getPull(repo, options.prNumber)

  if (!feature(config, "pull_request_review")) {
    ctx.log("pull_request_review is disabled")
    return { skipped: true }
  }
  const skipped = isSkipped(config, pull, options.requested === true)
  if (skipped) {
    ctx.log(`PR #${pull.number} is excluded: ${skipped}`)
    return { skipped: true, reason: skipped }
  }

  // A review is read-only by contract. It reads the checkout, never writes to it,
  // and the only GitHub write it performs is posting comments with suggestions.
  const before = await state(ctx.workspace).catch(() => null)

  const files = await github.listPullFiles(repo, pull.number)
  const filtered = filterFiles(config, files)
  ctx.log(`reviewing ${filtered.length}/${files.length} changed files`)

  const facts = repoFacts(await listRootFiles(ctx))
  const compiled = compileConfig(config, { mode: "review", workspace: ctx.workspace })
  for (const warning of compiled.warnings) ctx.log(`config: ${warning}`)

  const prompt = reviewPrompt({
    repo: `${repo.owner}/${repo.repo}`,
    prNumber: pull.number,
    title: pull.title,
    author: pull.user.login,
    base: pull.base.ref,
    head: pull.head.ref,
    filesSummary: filesSummary(filtered),
    diffDigest: diffDigest(filtered, (bot(config).review?.max_diff_kb ?? 256) * 1024),
    facts,
  })

  const result = await runWithPrompt(ctx, "review", prompt, compiled.content, options.overrides)
  const review = parseReview(result, ctx)
  const meta = { model: compiled.model, cost: result.cost, durationMs: result.durationMs }

  const body = reviewSummaryBody(config, review, meta)
  const event = reviewEvent(config, review)

  const comments = options.inline === false ? [] : buildInlineComments(config, files, review)

  if (permission(config, "comment") === "allow") {
    await github.createReview(repo, pull.number, { body, event, comments })
    ctx.log(`posted review: ${comments.length} suggestion comment(s), verdict ${event}`)
  } else {
    ctx.log("comment permission denied; not posting the review")
  }

  // A reviewer has a shell, because it is often the only way to check whether a
  // suspected bug is real — and a shell can write a file without touching an
  // editing tool. So the review's promise is enforced here instead of by the tool
  // set: whatever the agent did to the tree is undone, and a commit it made is
  // moved back, so the pull request is the only place the review ever speaks.
  await restoreReviewWorkspace(ctx, before)

  return { review, posted: event, inline: comments.length }
}

/**
 * Why this pull request is not reviewed, or null.
 *
 * A reason, not a boolean: the skip is written to the log and, for a command,
 * posted as the answer. "Skipped" alone leaves the author wondering whether the
 * bot is broken.
 */
/**
 * Undo anything a review did to the checkout.
 *
 * Restoring only when the tree *changed* matters: a review may legitimately run
 * `npm test`, which leaves `node_modules` and a build directory behind. Those are
 * artifacts, not modifications, and wiping them would throw away work the person
 * who asked may still want to see in the log — `isGeneratedArtifact` already
 * keeps them out of any commit.
 *
 * A commit is different. If HEAD moved, the agent wrote history in a run that is
 * supposed to only comment, so it is reset and the stage is cleared.
 */
export async function restoreReviewWorkspace(ctx: Context, before: Awaited<ReturnType<typeof state>> | null) {
  if (!before) return { restored: false }
  const after = await state(ctx.workspace).catch(() => null)
  if (!after) return { restored: false }

  let restored = false

  if (after.sha !== before.sha) {
    ctx.log(`WARNING: review created a commit (${before.sha.slice(0, 7)} -> ${after.sha.slice(0, 7)}); resetting`)
    await git(ctx.workspace, ["reset", "--hard", before.sha]).catch(() => {})
    restored = true
  }

  const touched = after.changedFiles.filter((file) => !isGeneratedArtifact(file))
  if (touched.length) {
    ctx.log(`WARNING: review modified ${touched.length} source file(s); restoring: ${touched.slice(0, 5).join(", ")}`)
    await git(ctx.workspace, ["checkout", "--", "."]).catch(() => {})
    // `clean -fd` without `-x`: ignored files are dependencies and build output,
    // and deleting them would make the next step reinstall everything.
    await git(ctx.workspace, ["clean", "-fd"]).catch(() => {})
    restored = true
  }

  return { restored }
}

function isSkipped(config: BotConfig, pull: PullRequest, requested = false): string | null {
  const review = bot(config).review ?? {}
  if (pull.draft && review.draft !== true && !requested) return "it is a draft"
  if (review.ignore_titles?.some((pattern) => new RegExp(pattern).test(pull.title))) return "its title matches bot.review.ignore_titles"
  const labels = new Set(pull.labels?.map((label: { name: string }) => label.name) ?? [])
  if (review.skip_labels?.some((label) => labels.has(label))) return "it carries a bot.review.skip_labels label"
  if (review.require_labels?.length && !review.require_labels.every((label) => labels.has(label))) return "it is missing a bot.review.require_labels label"
  return null
}

function filterFiles(config: BotConfig, files: PullFile[]) {
  const review = bot(config).review ?? {}
  const maxKb = review.max_file_kb ?? 512
  return files.filter((file) => {
    if (review.include?.length && !review.include.some((pattern) => matchGlob(pattern, file.filename))) return false
    if (review.exclude?.some((pattern) => matchGlob(pattern, file.filename))) return false
    if ((file.changes ?? 0) * 40 > maxKb * 1024) return false
    return true
  })
}

export function matchGlob(pattern: string, value: string) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "@@")
    .replace(/\*/g, "[^/]*")
    .replace(/@@/g, ".*")
  return new RegExp(`^${escaped}$`).test(value)
}

function parseReview(result: RunResult, ctx: Context): ReviewResult {
  const parsed = result.resultJson as Partial<ReviewResult> | null
  if (!parsed) {
    ctx.log("the agent did not write a structured review; falling back to its text")
    return { summary: spoken(result), verdict: "COMMENT", findings: [] }
  }
  const review = bot(ctx.config).review ?? {}
  const min = severityRank(review.min_severity ?? "low")
  const findings = (parsed.findings ?? [])
    .filter((finding) => severityRank(finding.severity) <= min)
    .slice(0, review.max_comments ?? 25)
    .map((finding) => ({ ...finding, line: Number(finding.line) }))
  return {
    summary: parsed.summary?.trim() || "Review complete.",
    verdict: parsed.verdict ?? "COMMENT",
    findings,
    strengths: parsed.strengths,
  }
}

/**
 * A review posts inline comments only. It never approves and never requests
 * changes by default: the author decides what to accept, and every finding
 * carries a one-click ```suggestion block when a concrete fix exists.
 */
function reviewEvent(config: BotConfig, review: ReviewResult): "COMMENT" | "APPROVE" | "REQUEST_CHANGES" {
  const cfg = bot(config).review ?? {}
  if (review.verdict === "APPROVE" && cfg.approve_when_clean === true) return "APPROVE"
  switch (cfg.on_findings) {
    // Opt-in blocking modes, for teams that want the review to gate the merge button.
    case "request_changes":
    case "comment_and_request_changes":
      return "REQUEST_CHANGES"
    case "approve":
      return review.verdict === "APPROVE" ? "APPROVE" : "COMMENT"
    // Default: a plain review comment. GitHub renders suggestions as
    // "Commit suggestion" buttons the author can apply one at a time.
    default:
      return "COMMENT"
  }
}

/**
 * GitHub rejects an inline comment whose line is not part of the diff, and one
 * bad comment fails the whole review. Keep only lines we can prove are in the
 * patch, so a single hallucinated line never discards a valid review.
 */
export function buildInlineComments(config: BotConfig, files: PullFile[], review: ReviewResult) {
  const linesByFile = new Map<string, Set<number>>()
  for (const file of files) {
    linesByFile.set(file.filename, rightSideLines(file.patch ?? ""))
  }
  const comments: { path: string; line: number; side: "RIGHT"; body: string }[] = []
  for (const finding of review.findings) {
    const lines = linesByFile.get(finding.path)
    if (!lines || !lines.has(finding.line)) continue
    comments.push({ path: finding.path, line: finding.line, side: "RIGHT", body: findingBody(config, finding) })
  }
  return comments
}

/** Extract line numbers that exist on the new side of a unified diff. */
export function rightSideLines(patch: string): Set<number> {
  const lines = new Set<number>()
  if (!patch) return lines
  let current = 0
  for (const raw of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
    if (hunk) {
      current = Number(hunk[1]) - 1
      continue
    }
    if (raw.startsWith("+")) {
      current += 1
      lines.add(current)
    } else if (raw.startsWith(" ")) {
      current += 1
      lines.add(current)
    }
  }
  return lines
}

// --------------------------------------------------------------------- issues

export async function handleIssue(
  ctx: Context,
  number: number,
  mode: "triage" | "answer" | "implement",
  options: { overrides?: RequestOverrides; followUp?: string } = {},
) {
  const { github, repo, config } = ctx
  if (!feature(config, "issues")) return { skipped: true }
  const issue = await github.getIssue(repo, number)
  if (issue.pull_request) return { skipped: true, reason: "this is a pull request" }

  // Say it was received before doing anything slow. A new issue that sits for
  // three minutes with no acknowledgement reads as a bot that did not notice.
  if (mode === "implement") {
    await react(github, repo, subjectFor({ number, isPull: false }), REACTIONS.accepted)
  }

  const comments = await github.paginate<{ user: { login: string }; body: string }>(
    `/repos/${repo.owner}/${repo.repo}/issues/${number}/comments?per_page=100`,
    3,
  )
  const discussion = comments
    .slice(-20)
    .map((comment) => `**@${comment.user.login}:** ${comment.body}`)
    .join("\n\n")

  const facts = repoFacts(await listRootFiles(ctx))

  // A change gets its branch and its draft pull request first, so the issue
  // shows where the work is from the first minute. Preparation is two API calls
  // and cannot be undone by the agent, which is why it is safe in front of a run
  // that may take twenty minutes and fail.
  let prepared: PreparedWork | undefined
  let preparedError: string | null = null
  if (mode === "implement") {
    const work = await prepareWork(ctx, {
      issueNumber: number,
      title: issue.title,
      body: issue.body ?? "",
      requestId: number,
      followUp: options.followUp,
    }).catch((error: any) => ({ rejected: String(error?.message ?? error) }))
    if ("rejected" in work) preparedError = work.rejected
    else prepared = work
  }

  // The first pass must read the branch that will carry the change, not the
  // default branch the runner checked out. The fetch is by explicit ref: a
  // failed fetch used to leave another branch in `FETCH_HEAD`, so this issue's
  // branch could start from a different issue's work.
  if (prepared) {
    // The workflow checks out with `persist-credentials: false`, so the first
    // fetch needs the bot's own credential before it can read the branch.
    await configureIdentity(ctx.workspace, config)
    await enableAgentPush(ctx.workspace)
    if (!(await checkoutRemoteBranch(ctx.workspace, prepared.branch))) {
      ctx.log(`could not read ${prepared.branch} from origin; the agent will start from the current tree`)
    }
  }

  // One agent per implementation. It receives the branch, writes the change and
  // delivers it (commit and push) itself; the bot only writes the description.
  // The old shape ran the issue through this agent and then through a second one
  // inside `implementIssue`, so the work was billed twice and the branch could
  // carry files the first pass never wrote.
  if (mode === "implement") {
    if (!prepared) {
      const note = `I cannot create a branch: ${preparedError ?? "the work branch could not be prepared"}. A maintainer has to enable ` +
        "`bot.permissions.manage_branches` and `bot.permissions.push_pr_branch`."
      if (permission(config, "comment") === "allow") {
        await github.comment(repo, number, commandReplyBody(config, note, { actor: "opencode", command: "implement" }))
      }
      return { rejected: preparedError ?? "the work branch could not be prepared" }
    }

    let done: Awaited<ReturnType<typeof implementIssue>>
    try {
      done = await implementIssue(
        { github, repo, config, workspace: ctx.workspace, log: ctx.log },
        {
          issueNumber: number,
          title: issue.title,
          body: issue.body ?? "",
          requestId: number,
          followUp: options.followUp,
          prepared,
          discussion,
          facts: `${facts}\nBase branch: \`${prepared.base}\`.`,
        },
        async (implementPrompt) => {
          const pass = await runWithPrompt(ctx, "implement", implementPrompt, compiledFor(config, "implement", ctx.workspace).content, options.overrides)
          return { text: pass.text, resultJson: pass.resultJson, model: pass.model, cost: pass.cost }
        },
      )
    } catch (error: any) {
      // The branch and the pull request already exist, so the failure has a
      // place to be reported. Reporting it here, instead of letting the job die
      // with a stack trace in a log nobody opens, is the difference between a
      // bot that is broken and one that is visibly broken.
      await react(github, repo, subjectFor({ number, isPull: false }), REACTIONS.failed)
      if (permission(config, "comment") === "allow") {
        const target = prepared.pr?.number ?? number
        const where = prepared.pr ? "the pull request" : "the issue"
        await github
          .comment(repo, target, commandReplyBody(config, `This pass failed on ${where}: ${String(error?.message ?? error).slice(0, 500)}`, { actor: "opencode", command: "implement" }))
          .catch(() => {})
      }
      throw error
    }

    if ("rejected" in done) {
      if (permission(config, "comment") === "allow") {
        const note = `I cannot create a branch: ${done.rejected}. A maintainer has to enable ` +
          "`bot.permissions.manage_branches` and `bot.permissions.push_pr_branch`."
        await github.comment(repo, number, commandReplyBody(config, note, { actor: "opencode", command: "implement" }))
      }
      return done
    }

    if (done.pr) {
      await react(github, repo, subjectFor({ number, isPull: false }), REACTIONS.done)
      return { implemented: true, ...done }
    }

    // The branch exists but the agent produced nothing to commit: say so on the
    // issue, pointing at the pull request instead of a triage summary that reads
    // like the request was never picked up.
    const note = `I set up \`${done.branch}\`, but this pass did not produce a change to commit. Ask for another pass when you want me to try again.`
    if (permission(config, "comment") === "allow") {
      await github.comment(repo, number, commandReplyBody(config, note, { actor: "opencode", command: "implement" }))
    }
    return { implemented: false, branch: done.branch, pr: null }
  }

  const compiled = compileConfig(config, { mode: "issues", workspace: ctx.workspace })
  const prompt = issuePrompt({
    repo: `${repo.owner}/${repo.repo}`,
    number: issue.number,
    title: issue.title,
    body: options.followUp ? `${issue.body ?? ""}\n\n## Requested change\n\n${options.followUp}` : (issue.body ?? ""),
    labels: issue.labels.map((label) => label.name),
    comments: discussion,
    facts,
    mode,
  })

  const result = await runWithPrompt(ctx, "issues", prompt, compiled.content, options.overrides)
  const parsed = result.resultJson as any

  const body =
    parsed && parsed.summary
      ? issueTriageBody(config, parsed, { model: compiled.model, cost: result.cost })
      : commandReplyBody(config, spoken(result), { actor: "opencode", command: mode })

  if (parsed?.labels?.length && permission(config, "manage_issues") === "allow") {
    const labels = bot(config).labels ?? []
    const allowed = parsed.labels.filter((label: string) => labels.length === 0 || labels.includes(label))
    if (allowed.length) await github.addLabels(repo, number, allowed).catch((error) => ctx.log(`labels: ${error.message}`))
  }

  if (permission(config, "comment") === "allow") await github.comment(repo, number, body)
  return { triaged: true, labels: parsed?.labels }
}

// -------------------------------------------------------------------- autofix

export async function handleWorkflowFailure(ctx: Context, runId: number) {
  const { github, repo, config } = ctx
  if (!feature(config, "workflow_autofix")) return { skipped: true }
  if (bot(config).autofix?.on_failure === false) return { skipped: true }

  const run = await github.getWorkflowRun(repo, runId)
  if (run.conclusion !== "failure") return { skipped: true, reason: `conclusion is ${run.conclusion}` }
  const autofix = bot(config).autofix ?? {}
  if (autofix.ignore_workflows?.some((pattern) => matchGlob(pattern, run.path))) {
    return { skipped: true, reason: "workflow is ignored" }
  }
  if (autofix.workflows?.length && !autofix.workflows.some((p) => matchGlob(p, run.path))) {
    return { skipped: true, reason: "workflow is not in the watched list" }
  }

  const jobs = await github.getWorkflowRunJobs(repo, runId)
  const failed = jobs.jobs.filter((job) => job.conclusion === "failure")
  if (!failed.length) return { skipped: true, reason: "no failed jobs" }

  const failedJobs = failed
    .map((job) => `- ${job.name}\n${job.steps.filter((s) => s.conclusion === "failure").map((s) => `  - step ${s.number}: ${s.name}`).join("\n")}`)
    .join("\n")

  let logExcerpt = ""
  for (const job of failed.slice(0, 2)) {
    try {
      const log = await github.getJobLog(repo, job.id)
      logExcerpt += `\n### ${job.name}\n` + tail(log, 4000)
    } catch (error) {
      logExcerpt += `\n### ${job.name}\n(could not read log: ${(error as Error).message})\n`
    }
  }

  const workflowFile = await github
    .getFile(repo, run.path.startsWith(".github/") ? run.path : `.github/workflows/${run.path.split("/").pop()}`, run.head_sha)
    .then((file) => file?.content ?? null)
    .catch(() => null)

  const compiled = compileConfig(config, { mode: "autofix", workspace: ctx.workspace })
  const prompt = autofixPrompt({
    repo: `${repo.owner}/${repo.repo}`,
    runUrl: run.html_url,
    workflow: run.name,
    branch: run.head_branch,
    sha: run.head_sha,
    failedJobs,
    logExcerpt,
    workflowFile,
  })

  const result = await runWithPrompt(ctx, "autofix", prompt, compiled.content)
  const parsed = result.resultJson as any
  if (!parsed?.fixable) {
    if (permission(config, "comment") === "allow" && run.pull_requests[0]) {
      await github.comment(repo, run.pull_requests[0].number, autofixBody(config, {
        diagnosis: parsed?.diagnosis ?? spoken(result),
        fixable: false,
        summary: "",
        explanation: "",
        commit_message: "",
      }, { runUrl: run.html_url, branch: run.head_branch }))
    }
    return { fixable: false, diagnosis: parsed?.diagnosis }
  }

  // The fix lands on a branch named after the failing workflow, the branch and
  // the commit, so two failures never collide on one branch and re-running the
  // same failure reuses it.
  const prefix = bot(config).autofix?.branch_prefix ?? "opencode/autofix-"
  const slug = `${run.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30)}-${run.head_branch.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 40)}-${run.head_sha.slice(0, 7)}`
  const changed = await pushChanges(ctx, compiled.content, {
    branch: bot(config).autofix?.open_pr === false ? run.head_branch : `${prefix}${slug}`,
    openPr: bot(config).autofix?.open_pr !== false,
    title: parsed.commit_message ?? `ci: fix ${run.name}`,
    base: bot(config).autofix?.open_pr === false ? run.head_branch : (bot(config).base_branch ?? "main"),
    body: autofixBody(config, parsed, { runUrl: run.html_url, branch: run.head_branch }),
    startSha: result.startSha,
  })

  if (changed?.pr && permission(config, "comment") === "allow") {
    await github.comment(repo, changed.pr, autofixBody(config, parsed, { runUrl: run.html_url, branch: run.head_branch }))
  }
  return { fixable: true, pr: changed?.pr }
}

/** Read the tail of a long log without loading it all into the prompt. */
export function tail(text: string, max: number) {
  const cleaned = text.replace(/\u001b\[[0-9;]*m/g, "")
  if (cleaned.length <= max) return cleaned
  return "…(truncated)…\n" + cleaned.slice(-max)
}

// ------------------------------------------------------------------ commands

export async function handleComment(
  ctx: Context,
  input: {
    body: string
    actor: string
    issueNumber: number
    kind: "issue" | "pull_request"
    /** The triggering comment, when the request came from one. */
    commentId?: number
    permission: string | null
    teams: string[]
  },
) {
  const { github, repo, config } = ctx

  // A comment on a pull request is about that pull request's code. GitHub does
  // not include a `pull_request` object in an `issue_comment` delivery, so the
  // workflow's checkout falls back to the default branch. Correct it before
  // anything reads the workspace — a diff against `master` is not a diff against
  // the branch the person is discussing.
  if (input.kind === "pull_request") {
    const pull = await github.getPull(repo, input.issueNumber).catch(() => null)
    if (pull?.head?.ref) {
      // `persist-credentials: false` means the workflow's checkout leaves no
      // credential behind, and an anonymous fetch cannot read the branch.
      await configureIdentity(ctx.workspace, config)
      await enableAgentPush(ctx.workspace)
      const on = await checkoutPullBranch(ctx.workspace, `${repo.owner}/${repo.repo}`, pull.head.ref).catch(() => null)
      if (on) ctx.log(`checkout: ${on}`)
      else ctx.log(`checkout: could not switch to ${pull.head.ref}; reading the default branch`)
    }
  }

  // `@provider/model#level` and `--model` / `--reasoning` in the message apply
  // to this request only. They are removed before parsing so `@x/y` is never
  // mistaken for a mention, and before the prompt so the model is not asked to
  // explain its own flag.
  const overrides = parseOverrides(input.body)
  const invocation = parseCommandBody(ctx.config, overrides.text)
  if (!invocation) return { skipped: true }

  let resolvedPermission = input.permission
  const cmdCfg = bot(config).commands
  const admins = cmdCfg?.admins ?? []
  const allowUsers = cmdCfg?.allow_users ?? []
  const allowTeams = cmdCfg?.allow_teams ?? []
  if (
    resolvedPermission === null &&
    !admins.includes(input.actor) &&
    allowUsers.length === 0 &&
    allowTeams.length === 0
  ) {
    const collab = await github
      .get<{ permission?: string }>(`/repos/${repo.owner}/${repo.repo}/collaborators/${encodeURIComponent(input.actor)}/permission`)
      .catch(() => null)
    if (collab?.permission) resolvedPermission = collab.permission
  }

  const actor: ActorContext = { login: input.actor, permission: resolvedPermission, teams: input.teams }
  const allowed = canRun(config, invocation, actor)
  if (!allowed.ok) {
    // Silence is worse than a refusal: a command that is ignored looks like the
    // bot is down, and the author retries it.
    ctx.log(`command rejected: ${allowed.reason}`)
    if (permission(config, "comment") === "allow") {
      await github.comment(repo, input.issueNumber, commandReplyBody(config, `I cannot run \`/${invocation.command}\`: ${allowed.reason}`, { actor: input.actor, command: invocation.command }))
    }
    return { rejected: allowed.reason }
  }

  // The run takes minutes. An acknowledgement at the start is the difference
  // between "working" and "ignored".
  const subject = subjectFor({ number: input.issueNumber, isPull: input.kind === "pull_request", commentId: input.commentId })
  await react(github, repo, subject, REACTIONS.accepted)

  if (overrides.model || overrides.reasoning) {
    // Logged on both sides: the run log says which model answered, and the
    // comment gets a line only if the request names one explicitly — a silent
    // override would make two answers that differ impossible to explain.
    ctx.log(`overrides: model=${overrides.model ?? "(configured)"} reasoning=${overrides.reasoning ?? "(configured)"}`)
  }

  if (invocation.command === "stop") {
    if (permission(config, "comment") === "allow") {
      await github.comment(repo, input.issueNumber, commandReplyBody(config, "Stopped.", { actor: input.actor, command: "stop" }))
    }
    await react(github, repo, subject, REACTIONS.done)
    return { stopped: true }
  }

  if (invocation.command === "help") {
    await github.comment(repo, input.issueNumber, helpText(config))
    return { replied: true }
  }

  if (invocation.command === "review") {
    if (input.kind !== "pull_request") return { skipped: true }
    return reviewPullRequest(ctx, { prNumber: input.issueNumber, extra: invocation.args.join(" "), requested: true, overrides })
  }

  if (invocation.command === "merge") {
    return mergePull(ctx, input.issueNumber)
  }

  if (invocation.command === "rebase") {
    if (input.kind !== "pull_request") return { skipped: true, reason: "rebase needs a pull request" }
    return resolveConflicts(ctx, input.issueNumber)
  }

  if (invocation.command === "sync") {
    if (input.kind !== "pull_request") return { skipped: true, reason: "sync needs a pull request" }
    return describePull(ctx, input.issueNumber, overrides)
  }

  // `continue` is the second pass: the same issue, the same branch, one more
  // attempt. It is what an author types when the first result was close.
  if (invocation.command === "continue") {
    if (input.kind !== "pull_request") {
      // On an issue, continue means "finish the work you started".
      const issue = await github.getIssue(repo, input.issueNumber)
      const branch = workBranch(config, input.issueNumber, issue.title)
      // A previous pass leaves the branch even when the pull request could not
      // be opened; only the absence of both means there is nothing to continue.
      const linked = await findPullForBranch(github, repo, branch)
      const onBranch = linked ? true : Boolean(await github.getRef(repo, branch).catch(() => null))
      if (!onBranch) return { skipped: true, reason: "no working branch for this issue yet" }
      return implementIssue(
        { github, repo, config, workspace: ctx.workspace, log: ctx.log },
        { issueNumber: input.issueNumber, title: issue.title, body: `${issue.body ?? ""}\n\n## Follow-up\n\n${invocation.args.join(" ") || "Another pass: finish what the previous run left."}`, requestId: input.issueNumber },
        async (prompt) => {
          const again = await runWithPrompt(ctx, "implement", prompt, compiledFor(config, "implement", ctx.workspace).content)
          return { text: again.text, resultJson: again.resultJson }
        },
      )
    }

    const pull = await github.getPull(repo, input.issueNumber)
    const issueNumber = issueFromText(`${pull.head.ref}\n${pull.body ?? ""}`)
    if (!issueNumber) {
      // Say so. A silent skip is indistinguishable from a crashed run, and this
      // is the one case an author cannot diagnose from the pull request.
      const reason =
        "this pull request is not linked to an issue, so there is no work branch to continue. Name the issue in the description (`Refs #12`) or use `/bot fix` with a description of the change."
      if (permission(config, "comment") === "allow") {
        await github.comment(repo, input.issueNumber, commandReplyBody(config, reason, { actor: input.actor, command: invocation.command }))
      }
      return { skipped: true, reason }
    }
    const issue = await github.getIssue(repo, issueNumber)
    return implementIssue(
      { github, repo, config, workspace: ctx.workspace, log: ctx.log },
      {
        issueNumber,
        title: issue.title,
        body: `${issue.body ?? ""}\n\n## Follow-up requested on the pull request\n\n${invocation.args.join(" ") || input.body}`,
        requestId: issueNumber,
      },
      async (prompt) => {
        const again = await runWithPrompt(ctx, "implement", prompt, compiledFor(config, "implement", ctx.workspace).content)
        return { text: again.text, resultJson: again.resultJson }
      },
    )
  }

  if (invocation.command === "close" || invocation.command === "reopen") {
    const state = invocation.command === "close" ? "closed" : "open"
    if (permission(config, "manage_issues") !== "allow") return { rejected: "manage_issues is not allowed" }
    await github.updateIssue(repo, input.issueNumber, { state })
    return { state }
  }

  if (invocation.command === "label") {
    if (permission(config, "manage_issues") !== "allow") return { rejected: "manage_issues is not allowed" }
    const add = invocation.args.filter((a) => !a.startsWith("-")).map((a) => a.replace(/^\+/, ""))
    const remove = invocation.args.filter((a) => a.startsWith("-")).map((a) => a.slice(1))
    if (add.length) await github.addLabels(repo, input.issueNumber, add)
    for (const label of remove) {
      await github.delete(`/repos/${repo.owner}/${repo.repo}/issues/${input.issueNumber}/labels/${encodeURIComponent(label)}`).catch(() => {})
    }
    return { labels: { add, remove } }
  }

  if (invocation.command === "assign") {
    if (permission(config, "manage_issues") !== "allow") return { rejected: "manage_issues is not allowed" }
    const users = invocation.args.map((a) => a.replace(/^@/, ""))
    await github.addAssignees(repo, input.issueNumber, users)
    return { assigned: users }
  }

  if (invocation.command === "describe") {
    return describePull(ctx, input.issueNumber, overrides)
  }

  // `implement` is its own flow: branch, draft pull request, commits. It used to
  // run a generic command pass first and then the implementer, so the agent read
  // the same issue twice and the first run's output was thrown away.
  if (invocation.command === "implement") {
    // On a pull request, "implement this" means edit the branch being reviewed.
    // Sending it to `handleIssue` would look for an issue with that number,
    // find a pull request instead, and skip — which reads as the bot ignoring
    // the request.
    if (input.kind === "pull_request") {
      return implementOnBranch(ctx, input.issueNumber, invocation.args.join(" "), overrides)
    }
    return handleIssue(ctx, input.issueNumber, "implement", {
      overrides,
      followUp: invocation.args.join(" ") || undefined,
    })
  }

  // Everything else is an agent task: explain, fix, test, docs, triage, answer.
  //
  // Some of these write. `fix`, `test`, `docs` and `implement` say so in the help
  // text, and the agent does the work — but the pass used to end at a comment,
  // so the files it edited were left in the workspace and discarded with the
  // job. The commit is the deliverable; the comment describes it.
  const issue = await github.getIssue(repo, input.issueNumber)
  const writes = WRITING_COMMANDS.has(invocation.command)
  const mode: TaskMode = "commands"

  // A command that writes needs to edit the working branch, not the default
  // branch the runner checked out. `prepareWork` creates (or finds) the issue's
  // branch up front and the workspace is switched onto it, so the agent's edits
  // land on the branch that will carry them — not on `main`, from where
  // `ensureBranch` would have to rescue them with a rebase after the fact.
  let prepared: PreparedWork | undefined
  if (writes && input.kind !== "pull_request" && permission(config, "push_pr_branch") === "allow") {
    const work = await prepareWork(ctx, {
      issueNumber: input.issueNumber,
      title: issue.title,
      body: issue.body ?? "",
      requestId: input.issueNumber,
    }).catch((error: any) => {
      ctx.log(`could not prepare the work branch: ${String(error?.message ?? error).slice(0, 200)}`)
      return null
    })
    if (work && !("rejected" in work)) {
      prepared = work
      if (!(await checkoutRemoteBranch(ctx.workspace, work.branch))) {
        ctx.log(`could not read ${work.branch} from origin; the agent will start from the current tree`)
      }
    }
  }
  // A command that only explains must not be able to edit: its output is a
  // comment, so anything it wrote to the tree would be discarded when the job
  // ended — after the model had spent the tokens to produce it.
  const compiled = compileConfig(config, { mode, workspace: ctx.workspace, writes })
  const prompt = commandPrompt({
    command: invocation.command,
    args: invocation.args,
    repo: `${repo.owner}/${repo.repo}`,
    target: input.kind === "pull_request" ? `pull request #${input.issueNumber}` : `issue #${input.issueNumber}`,
    actor: input.actor,
    body: overrides.text,
    context:
      `${issue.title}\n\n${issue.body ?? ""}\n\nFiles: ${(await listRootFiles(ctx)).slice(0, 200).join(", ")}` +
      (prepared ? `\n\nWorking branch: \`${prepared.branch}\` (base \`${prepared.base}\`), already checked out.` : ""),
  })

  let result: Awaited<ReturnType<typeof runWithPrompt>>
  const previousBranch = process.env.OPENCODE_WORK_BRANCH
  if (prepared) {
    await guardBranch(ctx.workspace, prepared.branch)
    process.env.OPENCODE_WORK_BRANCH = prepared.branch
  }
  try {
    result = await runWithPrompt(ctx, mode, prompt, compiled.content, overrides)
  } finally {
    if (previousBranch === undefined) delete process.env.OPENCODE_WORK_BRANCH
    else process.env.OPENCODE_WORK_BRANCH = previousBranch
  }

  // Commit before commenting: the comment is the receipt for the work, and a
  // receipt that arrives before the commit can describe a push that then fails.
  const pushed = writes
    ? await commitCommandWork(ctx, input, invocation.command, spoken(result), result.startSha, prepared)
    : null
  // A structured reply when the run's JSON has the parts, and the plain text
  // otherwise: a wall of prose from a long run reads as noise, sections read as
  // an answer.
  const json = (result as { resultJson?: Record<string, unknown> }).resultJson ?? {}
  const body = pushed?.commit
    ? structuredReplyBody(
        config,
        {
          command: invocation.command,
          summary: (json.summary as string) ?? spoken(result),
          changes: (json.changes as string[] | undefined) ?? [],
          tests: (json.tests as string | undefined) ?? undefined,
          files: pushed.files,
          branch: pushed.branch,
          pr: pushed.pr,
        },
        { actor: input.actor, command: invocation.command, model: result.model, cost: result.cost, durationMs: result.durationMs },
      )
    : commandReplyBody(config, spoken(result), { actor: input.actor, command: invocation.command })

  if (permission(config, "comment") === "allow") {
    await github.comment(repo, input.issueNumber, body)
  }
  await react(github, repo, subjectFor({ number: input.issueNumber, isPull: input.kind === "pull_request", commentId: input.commentId }), REACTIONS.done)
  return { replied: true, ...(pushed ?? {}) }
}

/**
 * What the model said, with the narration it said along the way removed.
 *
 * A reply that opens with "I'll start by reading the README" and then answers is
 * the model thinking out loud: those lines are useful in the run log, where they
 * show why a tool was called, and out of place in a comment on an issue, where
 * they read as the bot talking to itself. `result.answer` is the text after the
 * last tool call; `result.text` is the whole transcript.
 */
function spoken(result: { answer?: string; text: string }): string {
  return (result.answer ?? "").trim() || result.text.trim()
}

/** Commands whose job is to change the repository, not to describe it. */
const WRITING_COMMANDS = new Set(["fix", "test", "docs"])

/**
 * Commit what a command produced and put it where it belongs.
 *
 * On a pull request the commit goes to the branch under review, which is what
 * `fix` means there. On an issue there is no branch yet, so the work gets one —
 * the same prefix and the same draft pull request the issue flow uses, rather
 * than a commit on the default branch nobody asked for.
 */
async function commitCommandWork(
  ctx: Context,
  input: { issueNumber: number; kind: "issue" | "pull_request" },
  command: string,
  summary: string,
  startSha?: string,
  preparedWork?: PreparedWork,
): Promise<{ commit?: string; branch?: string; pr?: number; files?: { filename: string; additions: number; deletions: number; status: string }[] } | null> {
  const { github, repo, config } = ctx
  if (permission(config, "push_pr_branch") !== "allow") return null

  // Guard: the agent must still be on the branch this pass prepared (or, for a
  // pull request, the branch under review). If it checked another branch out
  // despite the prompt, committing here would push one task's work onto
  // another's branch — or onto the default branch.
  const on = await git(ctx.workspace, ["rev-parse", "--abbrev-ref", "HEAD"]).then((r) => r.stdout.trim()).catch(() => "")
  const expected = preparedWork?.branch ?? null
  if (expected && on && on !== expected && on !== "HEAD") {
    ctx.log(`${command}: the agent left the working branch (on ${on}, expected ${expected}); switching back before committing`)
    const restored = await checkoutRemoteBranch(ctx.workspace, expected)
    if (!restored) await git(ctx.workspace, ["checkout", expected]).catch(() => null)
  }
  const onBranch = expected ? (await git(ctx.workspace, ["rev-parse", "--abbrev-ref", "HEAD"]).then((r) => r.stdout.trim()).catch(() => "")) : on
  if (expected && onBranch !== expected) {
    ctx.log(`${command}: refusing to commit on ${onBranch}; the work belongs on ${expected}`)
    return null
  }

  // The base is the branch the run started on, so whatever the agent committed
  // on top of it is collected rather than mistaken for "nothing changed".
  const current = await collectWork(ctx.workspace, startSha ?? null, config)
  // Generated artifacts are filtered exactly as a normal commit filters them: a
  // `__pycache__` from running the tests is not a change.
  const touched = current.changedFiles.filter((file) => !isGeneratedArtifact(file))
  if (!touched.length) {
    ctx.log(`${command} produced no file changes`)
    return null
  }

  const message = `chore(${command}): ${summary.split("\n")[0]?.slice(0, 60) ?? command}`

  // The files the commit carries, for the reply. Read from the local diff so the
  // numbers are this pass's, not the branch's whole history.
  const stat = await git(ctx.workspace, ["diff", "--numstat", startSha ?? "HEAD", "HEAD"]).catch(() => ({ stdout: "", code: 1 }))
  const files = stat.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [additions, deletions, filename] = line.split("\t")
      return { filename: filename ?? "", additions: Number(additions ?? 0), deletions: Number(deletions ?? 0), status: "modified" as const }
    })
    .filter((file) => file.filename)

  if (input.kind === "pull_request") {
    const pull = await github.getPull(repo, input.issueNumber)
    const branch = pull.head.ref
    assertBranchWrites(config, branch)
    // Committed before it is validated, for the same reason as in
    // `implementIssue`: a refusal that leaves nothing behind is a refusal nobody
    // can inspect, and the runner deletes the workspace either way.
    const commit = await commitAll(ctx.workspace, message, config)
    if (!commit) return null
    assertWorkflowWrites(config, current.changedFiles)
    try {
      await push(ctx.workspace, branch, config)
    } catch (error) {
      if (!(error instanceof PushRejected)) throw error
      const rescued = await pushViaApi(ctx.workspace, branch, github, repo, config)
      if (!rescued) throw error
      ctx.log(`push rejected; the commit landed through the API as ${rescued.sha.slice(0, 7)}`)
    }
    return { commit: commit.sha.slice(0, 7), branch, files }
  }

  const issue = await github.getIssue(repo, input.issueNumber)
  // The branch was already prepared before the run; reusing it keeps the agent's
  // edits and the commit on the same branch without a second prepare.
  const prepared = preparedWork ?? (await prepareWork(ctx, {
    issueNumber: input.issueNumber,
    title: issue.title,
    body: issue.body ?? "",
    requestId: input.issueNumber,
  }).catch(() => null))
  if (!prepared || "rejected" in prepared) return null

  // Committed before it is validated: see the pull-request path above.
  const commit = await commitAll(ctx.workspace, message, config)
  if (!commit) return null
  assertWorkflowWrites(config, current.changedFiles)

  // Not `checkout -B <branch>`: the branch already exists remotely, seeded by
  // `prepareWork` with an empty commit so the draft pull request could be opened.
  // Starting the local branch at the current HEAD and pushing would be a
  // non-fast-forward against that seed and the whole command would be lost.
  // `ensureBranch` rebases this commit onto the branch as it actually is, and it
  // owns the push — including its API rescue when the push is refused.
  await ensureBranch(ctx.github, ctx.repo, prepared.branch, prepared.base, ctx.workspace, config)
  return { commit: commit.sha.slice(0, 7), branch: prepared.branch, pr: prepared.pr?.number, files }
}

function compiledFor(config: BotConfig, mode: TaskMode, workspace: string) {
  return compileConfig(config, { mode, workspace })
}

function parseCommandBody(config: BotConfig, body: string) {
  return parseInvocation(body, config)
}

export async function mergePull(ctx: Context, number: number) {
  const { github, repo, config } = ctx
  const pull = await github.getPull(repo, number)
  const isProtected = (bot(config).protected_branches ?? []).some((pattern) => matchGlob(pattern, pull.base.ref))
  const gate = isProtected ? permission(config, "merge_protected") : permission(config, "merge_pull_requests")
  if (gate !== "allow") return { rejected: `merge requires bot.permissions.${isProtected ? "merge_protected" : "merge_pull_requests"} = "allow"` }
  if (pull.merged) return { skipped: true, reason: "already merged" }

  const attempt = await mergeWithReason(github, repo, number, "squash")
  if (!attempt.merged) {
    // A conflict is actionable, so it is resolved rather than reported. Anything
    // else (checks, review, policy) is the author's to fix and is said plainly.
    if (attempt.conflict) {
      const fixed = await resolveConflicts(ctx, number)
      if (fixed.resolved) {
        const retry = await mergeWithReason(github, repo, number, "squash")
        if (retry.merged) {
          const closed = await closeLinkedIssues(github, repo, { number, body: pull.body, title: pull.title })
          await commentMerge(github, repo, number, { sha: retry.sha, method: "squash", issues: closed.closed })
          return { merged: true, conflictsResolved: true, sha: retry.sha }
        }
        return { merged: false, conflictsResolved: true, reason: retry.reason }
      }
      if (permission(config, "comment") === "allow") {
        await github.comment(repo, number, `I could not resolve the conflicts automatically: ${fixed.reason}`)
      }
      return { merged: false, reason: fixed.reason }
    }
    if (permission(config, "comment") === "allow") await github.comment(repo, number, `I cannot merge this yet: ${attempt.reason}`)
    return { merged: false, reason: attempt.reason }
  }

  const closed = await closeLinkedIssues(github, repo, { number, body: pull.body, title: pull.title })
  await commentMerge(github, repo, number, { sha: attempt.sha, method: "squash", issues: closed.closed })
  return { merged: true, sha: attempt.sha, closedIssues: closed.closed }
}

/**
 * Bring the branch up to date with its base and let the agent settle what git
 * could not, then push. Git's automatic resolution is trusted first: a conflict
 * that is only "both sides added a line" does not need a model.
 */
export async function resolveConflicts(ctx: Context, number: number) {
  const { github, repo, config } = ctx
  if (permission(config, "push_pr_branch") !== "allow") {
    return { resolved: false, reason: "push_pr_branch is not allowed" }
  }
  const pull = await github.getPull(repo, number)
  const branch = pull.head.ref
  const base = pull.base.ref

  const fetch = await git(ctx.workspace, ["fetch", "origin", base, branch, "--depth", "50"])
  if (fetch.code !== 0) return { resolved: false, reason: "could not fetch the branches" }

  await git(ctx.workspace, ["checkout", "-B", branch, `origin/${branch}`])
  const merge = await git(ctx.workspace, ["merge", "--no-edit", `origin/${base}`])
  if (merge.code !== 0) {
    const conflicts = await git(ctx.workspace, ["diff", "--name-only", "--diff-filter=U"])
    const files = conflicts.stdout.split("\n").filter(Boolean)
    if (!files.length) return { resolved: false, reason: sanitize(merge.stderr, process.env.GITHUB_TOKEN ?? "").slice(0, 400) }

    const compiled = compileConfig(config, { mode: "commands", workspace: ctx.workspace })
    const result = await runWithPrompt(
      ctx,
      "commands",
      `# Task: resolve a merge conflict\n\nThe branch \`${branch}\` conflicts with \`${base}\`. The conflicted files are checked out with conflict markers:\n\n${files.map((f) => `- \`${f}\``).join("\n")}\n\nResolve them so both changes survive. Keep the intent of each side; never delete a change just to make the conflict go away. Remove every conflict marker. Then answer in one short paragraph about what you decided.`,
      compiled.content,
    )
    ctx.log(`conflict resolution: ${result.text.slice(0, 120)}`)

    const left = await git(ctx.workspace, ["diff", "--name-only", "--diff-filter=U"])
    if (left.stdout.trim()) return { resolved: false, reason: `conflicts remain in ${left.stdout.trim().split("\n").join(", ")}` }
  }

  // The merge may have produced the commit itself.
  //
  // `git merge` commits when it succeeds without conflicts, so nothing is left
  // in the working tree for `commitAll` to stage and it returns null. Pushing
  // only when `commitAll` found something meant `/bot rebase` against a base
  // that merged cleanly did nothing at all: the resume-shaped success path, with
  // the merge sitting in the local checkout and discarded with the job.
  const commit = await commitAll(ctx.workspace, `chore: merge ${base} into ${branch}`, config)

  // A conflict resolution leaves its files uncommitted, so the commit above is
  // the usual case. A clean merge needs no second commit — push what the merge
  // already made, provided it actually differs from the branch remotely.
  const remote = await git(ctx.workspace, ["rev-parse", `origin/${branch}`]).catch(() => null)
  const local = await git(ctx.workspace, ["rev-parse", "HEAD"])
  const ahead = !remote || remote.stdout.trim() !== local.stdout.trim()
  if (ahead) {
    // The shared helper, not a bare `git push`: it runs the branch permission
    // check and uses the same token as every other write, so a conflict fix
    // cannot reach a branch the bot is not allowed to touch.
    await push(ctx.workspace, branch, config)
    ctx.log(`${commit ? "resolved and committed" : "merged"}: pushed to ${branch}`)
  } else {
    // Already up to date is a success, not a silent no-op: the branch had the
    // base merged into it from a previous run.
    ctx.log(`${branch} already contains ${base}`)
  }
  return { resolved: true, files: commit?.files.length ?? 0, merged: !commit }
}

export async function describePull(ctx: Context, number: number, overrides?: RequestOverrides) {
  const { github, repo, config } = ctx
  const pull = await github.getPull(repo, number)
  const compiled = compileConfig(config, { mode: "describe", workspace: ctx.workspace })
  const result = await runWithPrompt(ctx, "describe", describePrompt({
    repo: `${repo.owner}/${repo.repo}`,
    prNumber: number,
    base: pull.base.ref,
    head: pull.head.ref,
    currentBody: pull.body ?? "",
    title: pull.title,
  }), compiled.content, overrides)
  if (permission(config, "manage_pull_requests") !== "allow") return { rejected: "manage_pull_requests is not allowed" }
  await github.updatePull(repo, number, { body: spoken(result) })
  return { described: true }
}

// ------------------------------------------------------------------- helpers

const traceSeqByKey = new Map<string, number>()
let activeTraceMeta: TraceMeta | undefined

async function runWithPrompt(
  ctx: Context,
  mode: TaskMode,
  prompt: string,
  content: Record<string, unknown>,
  overrides?: RequestOverrides,
) {
  const resultPath = join(workRoot(), `opencode-result-${Date.now()}.json`)
  const env = { ...process.env, OPENCODE_RESULT_FILE: resultPath } as Record<string, string>
  const configured = typeof content.model === "string" ? content.model : undefined
  // A model named in the message wins over the configured one for this run only.
  const model = resolveModel(configured, overrides ?? { text: "" })

  // Recorded before the agent runs: it is the only reliable "where this pass
  // started" marker. Deriving it afterwards from a base ref would either miss
  // the agent's own commits or, worse, rewind past commits that were already on
  // the branch and re-commit them under the bot's name.
  const startSha = await git(ctx.workspace, ["rev-parse", "HEAD"]).then((r) => r.stdout.trim()).catch(() => "")

  // Two destinations, and neither is allowed to fail the run:
  //
  //   - the live room, which a browser is watching: immediate, best effort;
  //   - the batch sink, which is what survives and what the trace page reads.
  //
  // Both are no-ops when the dashboard is not configured, so a self-hosted bot
  // behaves exactly as it did before this existed.
  const traceKey = process.env.OPENCODE_TRACE_KEY ?? ""
  const dashboard = process.env.OPENCODE_DASHBOARD_URL ?? ""
  const secret = process.env.OPENCODE_TRACE_SECRET ?? ""
  const runId = process.env.OPENCODE_RUN_ID ? Number(process.env.OPENCODE_RUN_ID) : undefined
  const githubRunId = process.env.GITHUB_RUN_ID ? Number(process.env.GITHUB_RUN_ID) : undefined
  const branch = process.env.OPENCODE_WORK_BRANCH || (await git(ctx.workspace, ["rev-parse", "--abbrev-ref", "HEAD"]).then((r) => r.stdout.trim()).catch(() => ""))
  const meta: TraceMeta = {
    ...activeTraceMeta,
    task: activeTraceMeta?.task ?? mode,
    ...(branch && branch !== "HEAD" ? { branch } : {}),
  }

  const controller = new AbortController()
  let cancelledRemotely = false
  const live = dashboard && secret && traceKey
    ? openLiveLink({
        url: dashboard,
        secret,
        traceKey,
        onSignal: (signal) => {
          if (signal.t === "cancel") {
            cancelledRemotely = true
            controller.abort()
          }
        },
      })
    : nullLink()
  let seq = traceKey ? (traceSeqByKey.get(traceKey) ?? 0) : 0
  const sink = dashboard && secret && traceKey
    ? createTraceSink({
        url: dashboard,
        secret,
        repository: `${ctx.repo.owner}/${ctx.repo.repo}`,
        traceKey,
        runId: Number.isFinite(runId) ? runId : undefined,
        githubRunId: Number.isFinite(githubRunId) ? githubRunId : undefined,
        meta,
        startSeq: seq,
      })
    : nullSink()

  const emit = traceAdapter((event) => {
    live.send(seq, event)
    sink.write(event)
    seq += 1
    if (traceKey) traceSeqByKey.set(traceKey, seq)
  })

  ctx.log(`opencode run (${mode})${model ? ` with ${model}` : ""}`)
  if (live.connected()) ctx.log(`live: ${dashboard}`)
  let result = await runOpencode({
    message: `${prompt}\n\nThe result file is: ${resultPath}`,
    cwd: ctx.workspace,
    config: content,
    model,
    // The agent follows the task, so a review runs as a reviewer with no writing
    // tool rather than as the general bot. `bot.task_agents` can name another
    // one; the compiled permissions still belong to the task.
    agent: agentForMode(mode, ctx.config),
    auto: true,
    env,
    live: feature(ctx.config, "live_log"),
    signal: controller.signal,
    observe: emit,
  })

  // The last frames, in this order: the outcome, then the sockets closed. A
  // viewer that is told the status and then dropped shows a finished run rather
  // than a broken connection.
  const outcome = cancelledRemotely ? "cancelled" : result.ok ? "succeeded" : result.error?.includes("cancel") ? "cancelled" : "failed"
  // The answer goes with the status: the page can show what the run concluded
  // without waiting for the last batch to be stored, and a run whose process is
  // killed right after this has still said what it found.
  live.finish(outcome, result.ok ? undefined : result.error, result.answer, result.durationMs)
  live.close()
  await sink.close({
    status: outcome,
    ...(result.ok ? {} : { error: result.error ?? (cancelledRemotely ? "cancelled from dashboard" : "the run failed") }),
    ...(result.answer ? { answer: result.answer } : {}),
    ...(result.durationMs ? { durationMs: result.durationMs } : {}),
  })

  const attached = await attachResult(result, resultPath)
  return Object.assign(attached, { startSha })
}

async function attachResult(result: RunResult, resultPath: string) {
  let resultJson: unknown = null
  try {
    resultJson = await readResult(resultPath)
    await rm(resultPath, { force: true })
  } catch {
    /* the agent may not have written it */
  }

  if (!result.ok) {
    process.stderr.write(`[opencode-actions] run failed (exit ${result.exitCode}): ${result.error ?? ""}\n`)
  }

  return Object.assign(result, { resultJson })
}

/**
 * Make the change a comment asked for, on the pull request's own branch.
 *
 * `implement` on a pull request is the most direct thing anyone types — "apply
 * this", "@bot cambia el nombre"— and it used to be routed to the issue flow,
 * which looked for an issue with that number, found a pull request and skipped.
 * The branch is the one being reviewed, so the commit lands where the reviewer
 * can see it and the pull request updates by itself.
 */
export async function implementOnBranch(
  ctx: Context,
  prNumber: number,
  instruction: string,
  overrides?: RequestOverrides,
) {
  const { github, repo, config } = ctx
  if (permission(config, "push_pr_branch") !== "allow") return { rejected: "push_pr_branch is not allowed" }
  const pull = await github.getPull(repo, prNumber)
  const branch = pull.head.ref
  assertBranchWrites(config, branch)

  // A run started from a comment may have been checked out on the default
  // branch. Put the workspace on the pull request's branch before the prompt is
  // built so every file the agent reads is the file under review. The
  // credential comes first: the workflow checks out with
  // `persist-credentials: false`, so an anonymous fetch cannot read the branch.
  await configureIdentity(ctx.workspace, config)
  await enableAgentPush(ctx.workspace)
  const on = await checkoutPullBranch(ctx.workspace, `${repo.owner}/${repo.repo}`, branch).catch(() => null)
  if (on) ctx.log(`checkout: ${on}`)
  else ctx.log(`checkout: could not switch to ${branch}; reading the current branch`)

  const compiled = compileConfig(config, { mode: "implement", workspace: ctx.workspace })
  const prompt = issuePrompt({
    repo: `${repo.owner}/${repo.repo}`,
    number: prNumber,
    title: pull.title,
    body: `## Requested change\n\n${instruction || "Apply what the discussion asks for."}\n\n## Pull request\n\n${(pull.body ?? "").slice(0, 4000)}`,
    labels: [],
    comments: "",
    facts: `Working branch: \`${branch}\` (base \`${pull.base.ref}\`). The checkout is already on it.`,
    mode: "implement",
  }) + `

## Delivering the change

Commit the files this task changed and push the branch yourself:

\`\`\`sh
git add <the files you changed>
git commit -m "<what changed and why>"
git push origin HEAD
\`\`\`

The branch is already checked out and the credential is configured. Commit only
what this task touched — not build output, dependencies or editor state. Never
force-push and never touch another branch. If the push is refused, say so in
\`answer\` instead of retrying.
`

  await configureIdentity(ctx.workspace, config)
  await enableAgentPush(ctx.workspace)
  await guardBranch(ctx.workspace, branch)
  const previousBranch = process.env.OPENCODE_WORK_BRANCH
  process.env.OPENCODE_WORK_BRANCH = branch
  let result: Awaited<ReturnType<typeof runWithPrompt>>
  try {
    result = await runWithPrompt(ctx, "implement", prompt, compiled.content, overrides)
  } finally {
    if (previousBranch === undefined) delete process.env.OPENCODE_WORK_BRANCH
    else process.env.OPENCODE_WORK_BRANCH = previousBranch
  }

  // The agent delivered its own commit, so nothing is collapsed or re-committed
  // here: rewriting the commit it pushed would make this push a non-fast-forward.
  // The bot only commits what the agent left in the tree, so the work is safe
  // when the commit step was skipped.
  const work = await state(ctx.workspace)
  const start = result.startSha || pull.head.sha
  const head = await git(ctx.workspace, ["rev-parse", "HEAD"])
    .then((read) => read.stdout.trim())
    .catch(() => start)
  const moved = Boolean(head) && head !== start

  if (!moved && !work.dirty) {
    ctx.log("the agent produced no file changes")
    if (permission(config, "comment") === "allow") {
      await github.comment(repo, prNumber, commandReplyBody(config, "This pass did not produce a change to commit.", { actor: "opencode", command: "implement" }))
    }
    return { changed: false, branch }
  }

  let commit: { sha: string } | null = null
  if (work.dirty) {
    ctx.log(`${work.changedFiles.length} file${work.changedFiles.length === 1 ? "" : "s"} left uncommitted; committing them so the work is not lost`)
    commit = await commitAll(ctx.workspace, `chore: ${instruction.slice(0, 60) || "apply the requested change"}`, config)
    if (!commit && !moved) return { changed: false, branch }
  }
  assertWorkflowWrites(config, work.changedFiles)
  try {
    await push(ctx.workspace, branch, config)
  } catch (error) {
    if (!(error instanceof PushRejected)) throw error
    const rescued = await pushViaApi(ctx.workspace, branch, github, repo, config)
    if (!rescued) throw error
    ctx.log(`push rejected; the commit landed through the API as ${rescued.sha.slice(0, 7)}`)
  }
  ctx.log(`pushed ${(commit?.sha ?? head).slice(0, 7)} to ${branch}`)

  await react(github, repo, subjectFor({ number: prNumber, isPull: true }), REACTIONS.done).catch(() => null)
  return { changed: true, branch, sha: commit?.sha ?? head, text: spoken(result).slice(0, 500) }
}

/** Commit whatever the agent produced and push it to a branch, optionally opening a PR. */
async function pushChanges(
  ctx: Context,
  _content: Record<string, unknown>,
  options: { branch: string; openPr: boolean; title: string; base: string; body: string; startSha?: string },
) {
  const { github, repo, config } = ctx
  if (bot(config).write === false) {
    ctx.log("bot.write is false; refusing to push")
    return null
  }
  const current = await collectWork(ctx.workspace, options.startSha ?? null, config)
  if (!current.dirty) {
    ctx.log("the agent produced no file changes")
    return null
  }
  assertWorkflowWrites(config, current.changedFiles)
  assertBranchWrites(config, options.branch)

  const commit = await commitAll(ctx.workspace, options.title, config)
  if (!commit) return null
  ctx.log(`committed ${commit.files.length} file(s) as ${commit.sha.slice(0, 7)}`)

  // Create the branch from the base, then push the commit onto it.
  const base = await github.getRef(repo, options.base)
  await github.createRef(repo, options.branch, base.object.sha).catch(() => {})
  await push(ctx.workspace, options.branch, config)

  if (!options.openPr) return { branch: options.branch, pr: null }

  const pull = await github.createPull(repo, {
    title: options.title.slice(0, 200),
    head: options.branch,
    base: options.base,
    body: options.body,
  })
  ctx.log(`opened PR #${pull.number}`)
  return { branch: options.branch, pr: pull.number }
}

async function listRootFiles(ctx: Context) {
  try {
    const entries = await ctx.github.listDir(ctx.repo, "")
    return entries.filter((entry) => entry.type === "file").map((entry) => entry.name)
  } catch {
    return []
  }
}

// ------------------------------------------------------- review comments

/**
 * Answer a comment left on a specific line of a pull request.
 *
 * This is the interaction Copilot users reach for most: a comment on a diff
 * line, answered where it was written. The payload already carries the file,
 * the line and the hunk, so no checkout reconstruction is needed.
 */
/**
 * Is this issue assigned to the bot?
 *
 * The assignee arrives in the payload, so no extra request is needed for the
 * common case. The login has to match the bot's own account, which is not
 * `github-actions[bot]`: it is the GitHub App, whose login ends in `[bot]` but
 * starts with the app slug.
 */
export function assigneeIsBot(payload: any, appSlug?: string): boolean {
  const assignee = String(payload?.assignee?.login ?? "").toLowerCase()
  if (!assignee) return false
  const slug = String(appSlug ?? process.env.OPENCODE_APP_SLUG ?? "opencode-actions-bot-new").toLowerCase()
  return assignee === `${slug}[bot]` || assignee === slug
}

/**
 * An issue was handed to the bot: write the branch, the commits and the pull
 * request. This is the same path `/implement` takes, so there is one
 * implementation of "turn an issue into a pull request", not two.
 */
export async function assignedToBot(ctx: Context, payload: any) {
  if (!assigneeIsBot(payload)) return { skipped: true, reason: "assigned to someone else" }
  if (!feature(ctx.config, "issues")) return { skipped: true, reason: "issues feature is off" }
  if (permission(ctx.config, "push_pr_branch") !== "allow") {
    // Do not start a run that cannot finish: say why on the issue instead.
    const number = payload.issue?.number
    if (number && permission(ctx.config, "comment") === "allow") {
      await ctx.github.comment(ctx.repo, number, commandReplyBody(ctx.config, "I was assigned, but `bot.permissions.push_pr_branch` is not `allow`, so I cannot open a branch. A maintainer has to enable it.", { actor: payload.sender?.login ?? "opencode", command: "implement" }))
    }
    return { rejected: "push_pr_branch is not allowed" }
  }
  return handleIssue(ctx, payload.issue.number, "implement")
}

export async function handleReviewComment(ctx: Context, payload: any) {
  const { github, repo, config } = ctx
  const comment = payload.comment
  const pullNumber = payload.pull_request.number

  // Never answer the bot's own reply, or a thread would grow by itself.
  const self = (process.env.GITHUB_ACTOR ?? "github-actions[bot]").toLowerCase()
  if (comment.user?.type === "Bot" || String(comment.user?.login ?? "").toLowerCase() === self) {
    return { skipped: true, reason: "own comment" }
  }

  const invocation = parseCommandBody(config, comment.body ?? "")
  const fix = wantsFix(comment.body ?? "")
  if (!invocation && !fix && !botMentioned(comment.body ?? "", config)) {
    // A plain comment on a line is not necessarily addressed to the bot.
    return { skipped: true, reason: "not addressed to the bot" }
  }

  if (permission(config, "comment") !== "allow") return { rejected: "comment permission denied" }

  const thread = await threadContext({
    github,
    repo,
    pullNumber,
    commentId: comment.id,
    inReplyToId: comment.in_reply_to_id,
  }).catch(() => "")

  const compiled = compileConfig(config, { mode: fix ? "commands" : "review", workspace: ctx.workspace })
  const prompt = reviewThreadPrompt({
    github,
    repo,
    path: comment.path,
    line: comment.line ?? comment.original_line ?? 0,
    diffHunk: comment.diff_hunk ?? "",
    body: comment.body ?? "",
    threadBody: thread,
    author: comment.user.login,
    pullNumber,
    commentId: comment.id,
  })

  const result = await runWithPrompt(ctx, fix ? "commands" : "review", prompt, compiled.content)

  let pushed = null
  if (fix) {
    pushed = await pushChanges(ctx, compiled.content, {
      branch: payload.pull_request.head.ref,
      openPr: false,
      base: payload.pull_request.base.ref,
      title: `fix: address review comment on ${comment.path}`,
      body: `Addresses the review comment on \`${comment.path}:${comment.line ?? "?"}\`.`,
      startSha: result.startSha,
    })
  }

  const body = pushed
    ? `${spoken(result)}

---
Pushed as a commit on \`${payload.pull_request.head.ref}\`.`
    : spoken(result) || "I could not produce an answer for this comment."

  await replyToReviewThread({ github, repo, pullNumber, commentId: comment.id, body })
  ctx.log(`replied to review comment ${comment.id}${pushed ? " and pushed a fix" : ""}`)
  return { replied: true, fixed: Boolean(pushed) }
}

/** True when the comment names the bot, e.g. "@opencode" or "/bot". */
export function botMentioned(body: string, config: BotConfig) {
  const name = (bot(config).name ?? "opencode").toLowerCase()
  const prefix = (bot(config).commands?.prefix ?? "/bot").toLowerCase()
  const lower = body.toLowerCase()
  return lower.includes(`@${name}`) || lower.includes(prefix)
}

// ------------------------------------------------------------- push review

/**
 * Review a push directly on the commits.
 *
 * `commit_review` exists for repositories where changes do not always come
 * through a pull request: a direct push still gets a review posted as a commit
 * comment, with the same finding schema and the same suggestion blocks.
 */
export async function reviewPush(ctx: Context, payload: any) {
  const { github, repo, config } = ctx
  const before = payload.before
  const after = payload.after
  if (!after || /^0+$/.test(after)) return { skipped: true, reason: "branch deleted" }

  const base = after === before ? `${after}^` : before
  const comparison = await github.compare(repo, base, after).catch(() => null)
  if (!comparison?.files?.length) return { skipped: true, reason: "no changed files" }

  const files = comparison.files.slice(0, 100)
  const compiled = compileConfig(config, { mode: "review", workspace: ctx.workspace })
  const prompt = reviewPrompt({
    repo: `${repo.owner}/${repo.repo}`,
    prNumber: 0,
    title: comparison.commits?.[0]?.commit?.message?.split("\n")[0] ?? "direct push",
    author: payload.pusher?.name ?? "unknown",
    base,
    head: after,
    filesSummary: filesSummary(files),
    diffDigest: diffDigest(files, (bot(config).review?.max_diff_kb ?? 256) * 1024),
    facts: repoFacts(await listRootFiles(ctx)),
  })

  // A push has no message of its own to name a model in; the configured one is
  // the only answer, which is why there is no override here.
  const result = await runWithPrompt(ctx, "review", prompt, compiled.content)
  const review = parseReview(result, ctx)
  if (!review.findings.length) return { reviewed: true, findings: 0 }

  const body = reviewSummaryBody(config, review, {
    model: compiled.model,
    cost: result.cost,
    durationMs: result.durationMs,
  })
  if (permission(config, "comment") === "allow") {
    // A commit comment has its own endpoint; the issues endpoint wants a number.
    await github.post(`/repos/${repo.owner}/${repo.repo}/commits/${after}/comments`, { body })
  }

  return { reviewed: true, findings: review.findings.length }
}

// ------------------------------------------------------------------- dispatch

export type EventName =
  | "pull_request"
  | "issue_comment"
  | "pull_request_review"
  | "pull_request_review_comment"
  | "workflow_run"
  | "push"
  | "workflow_dispatch"
  | "manual"
  | "issues"

function triggerForEvent(event: EventName): RunTrigger {
  switch (event) {
    case "issues":
      return "issue"
    case "pull_request":
    case "pull_request_review":
      return "pull_request"
    case "issue_comment":
      return "issue_comment"
    case "pull_request_review_comment":
      return "pull_request_review_comment"
    case "push":
      return "push"
    case "workflow_run":
      return "workflow_run"
    default:
      return "manual"
  }
}

function requestSummaryForEvent(event: EventName, payload: any): string | undefined {
  const raw =
    payload?.request ??
    payload?.comment?.body ??
    payload?.review?.body ??
    payload?.issue?.title ??
    payload?.pull_request?.title ??
    payload?.workflow_run?.name ??
    undefined
  return raw ? String(raw).slice(0, 2000) : undefined
}

/**
 * Run a manual implementation launched from the dashboard without an existing issue.
 * Creates a working branch, lets the agent commit and push, and opens a draft PR.
 */
async function implementManual(ctx: Context, instruction: string, overrides?: RequestOverrides, runId?: number) {
  const { github, repo, config } = ctx
  if (permission(config, "manage_branches") !== "allow" || permission(config, "push_pr_branch") !== "allow") {
    return { rejected: "manage_branches and push_pr_branch must be allowed" }
  }
  const base = await resolveBase(github, repo, config)
  const prefix = bot(config).work_branch_prefix ?? "opencode/"
  const branch = `${prefix}manual-${runId ?? Date.now()}`
  assertBranchWrites(config, branch)

  const headRef = await github.getRef(repo, base).catch(() => null)
  if (headRef) await github.createRef(repo, branch, headRef.object.sha).catch(() => {})
  await configureIdentity(ctx.workspace, config)
  await enableAgentPush(ctx.workspace)
  if (!(await checkoutRemoteBranch(ctx.workspace, branch))) {
    await git(ctx.workspace, ["checkout", "-B", branch]).catch(() => null)
  }

  const compiled = compileConfig(config, { mode: "implement", workspace: ctx.workspace })
  const prompt = `# Task: implement requested change\n\nBranch: \`${branch}\` (already checked out; the base is \`${base}\`)\n\n## Request\n\n${instruction || "Inspect the repository and apply the requested change."}\n\n## Delivering the change\n\nCommit the files this task changed and push the branch yourself:\n\n\`\`\`sh\ngit add <the files you changed>\ngit commit -m "<what changed and why>"\ngit push origin HEAD\n\`\`\``

  await guardBranch(ctx.workspace, branch)
  const previousBranch = process.env.OPENCODE_WORK_BRANCH
  process.env.OPENCODE_WORK_BRANCH = branch
  let result: Awaited<ReturnType<typeof runWithPrompt>>
  try {
    result = await runWithPrompt(ctx, "implement", prompt, compiled.content, overrides)
  } finally {
    if (previousBranch === undefined) delete process.env.OPENCODE_WORK_BRANCH
    else process.env.OPENCODE_WORK_BRANCH = previousBranch
  }

  const tree = await state(ctx.workspace)
  const head = await git(ctx.workspace, ["rev-parse", "HEAD"]).then((r) => r.stdout.trim()).catch(() => result.startSha)
  const moved = Boolean(head) && head !== result.startSha
  if (!moved && !tree.dirty) return { unchanged: true, branch, pr: null, text: spoken(result) }

  if (tree.dirty) {
    await commitAll(ctx.workspace, (result.resultJson as any)?.commit_message ?? `feat: ${instruction.slice(0, 60) || "manual run"}`, config)
  }
  assertWorkflowWrites(config, tree.changedFiles)
  await ensureBranch(github, repo, branch, base, ctx.workspace, config)

  const pull = await github.createPull(repo, {
    title: ((result.resultJson as any)?.pr_title ?? instruction.split("\n")[0] ?? "Manual change").slice(0, 200),
    head: branch,
    base,
    body: ((result.resultJson as any)?.summary ?? spoken(result)) || "Implemented from dashboard.",
    draft: true,
  })
  return { implemented: true, branch, pr: pull.number }
}

/** Route a decoded GitHub event to the matching handler. */
/**
 * Run the handler for an event.
 *
 * `triage` is the worker's decision, when there is one. It is a hint, never a
 * substitute: the switch still owns what the event means, so a stale or wrong
 * intent cannot make an event do something it could not do before. What it saves
 * is the second guess — an issue whose text reads as a question skips writing a
 * branch, and one that reads as a change goes straight to the implementer.
 */
export async function dispatch(ctx: Context, event: EventName, payload: any, triage?: { intent: string; reason?: string }) {
  const previousMeta = activeTraceMeta
  activeTraceMeta = {
    trigger: triggerForEvent(event),
    threadNumber: payload?.issue?.number ?? payload?.pull_request?.number ?? payload?.threadNumber ?? null,
    request: requestSummaryForEvent(event, payload) ?? null,
  }
  try {
    switch (event) {
    case "pull_request": {
      const action = payload.action
      if (!["opened", "reopened", "synchronize", "ready_for_review"].includes(action)) return { skipped: true }

      // A draft the bot opened exists to accumulate commits. Waiting for the
      // author to mark it ready means the review arrives after the work is
      // finished, which is the one moment it is no longer useful. A push to a
      // draft is the bot's own branch moving: review what landed.
      const pushingDraft = action === "synchronize" && payload.pull_request.draft === true
      return reviewPullRequest(ctx, {
        prNumber: payload.pull_request.number,
        requested: pushingDraft || undefined,
      })
    }
    case "issue_comment": {
      if (payload.action !== "created") return { skipped: true }
      const isPull = Boolean(payload.issue.pull_request)
      return handleComment(ctx, {
        body: payload.comment.body ?? "",
        actor: payload.comment.user.login,
        issueNumber: payload.issue.number,
        kind: isPull ? "pull_request" : "issue",
        // The comment, not the thread: the reaction and the reply belong on the
        // line the person actually wrote.
        commentId: payload.comment.id,
        permission: null,
        teams: [],
      })
    }
    case "issues": {
      // An issue is a request to change the code. Opening one creates the work
      // branch and the pull request, which is what Copilot does; triage alone
      // left a diagnosis and no branch. Assigning is the same request made
      // again, so a report someone had to hand over behaves identically.
      if (payload.action === "assigned") return assignedToBot(ctx, payload)
      if (payload.action === "edited") {
        // The body was rewritten. That is how a request is corrected — "no, do
        // it on the parser instead" — and it carries the same choices a comment
        // does, so the model named in the new body is used for this pass.
        const body = String(payload.issue?.body ?? "")
        if (!botMentioned(body, ctx.config)) return { skipped: true }
        return handleIssue(ctx, payload.issue.number, "implement", { overrides: parseOverrides(body) })
      }
      if (payload.action === "opened") {
        // The worker read the issue and said what it wants. A question gets a
        // written answer; a change gets a branch and a pull request. Without a
        // decision the default is to implement, which is the Copilot flow.
        const mode = triage?.intent === "answer" ? "answer" : triage?.intent === "triage" ? "triage" : "implement"
        // The body may name a model, the same way a comment can. Writing
        // `@free-pi/glm-5.3-flash#max` in the issue is simpler than
        // opening a comment just to say which model should answer.
        const overrides = parseOverrides(String(payload.issue?.body ?? ""))
        return handleIssue(ctx, payload.issue.number, mode, { overrides })
      }
      if (payload.action === "reopened") return handleIssue(ctx, payload.issue.number, "triage")
      return { skipped: true }
    }
    case "pull_request_review": {
      if (payload.action !== "submitted") return { skipped: true }
      if (payload.review?.user?.type === "Bot") return { skipped: true, reason: "bot's own review" }
      if (!payload.pull_request?.number || !payload.review?.body) return { skipped: true }
      return handleComment(ctx, {
        body: payload.review.body,
        actor: payload.review.user.login,
        issueNumber: payload.pull_request.number,
        kind: "pull_request",
        permission: null,
        teams: [],
      })
    }
    case "pull_request_review_comment": {
      if (payload.action !== "created") return { skipped: true }
      if (!feature(ctx.config, "review_comments")) return { skipped: true }
      return handleReviewComment(ctx, payload)
    }
    case "workflow_run": {
      if (payload.action !== "completed") return { skipped: true }
      return handleWorkflowFailure(ctx, payload.workflow_run.id)
    }
    case "push": {
      if (!feature(ctx.config, "commit_review")) return { skipped: true }
      // A push with no commits (a tag or a branch delete) has nothing to review.
      if (!payload.commits?.length) return { skipped: true, reason: "no commits in the push" }
      return reviewPush(ctx, payload)
    }
    case "manual": {
      const command = String(payload.command ?? payload.task ?? "implement")
      const threadNumber = Number(payload.issue?.number ?? payload.pull_request?.number ?? payload.threadNumber ?? 0) || undefined
      const requestText = String(payload.request ?? "")
      const overrides = parseOverrides(requestText)
      const followUp = overrides.text || undefined

      if (command === "review") {
        if (!threadNumber) return { skipped: true, reason: "review requires a pull request number" }
        return reviewPullRequest(ctx, { prNumber: threadNumber, extra: followUp, requested: true, overrides })
      }
      if (command === "describe") {
        if (!threadNumber) return { skipped: true, reason: "describe requires a pull request number" }
        return describePull(ctx, threadNumber, overrides)
      }
      if (command === "implement") {
        if (threadNumber) {
          const issue = await ctx.github.getIssue(ctx.repo, threadNumber).catch(() => null)
          if (issue?.pull_request) return implementOnBranch(ctx, threadNumber, followUp ?? "", overrides)
          return handleIssue(ctx, threadNumber, "implement", { overrides, followUp })
        }
        return implementManual(ctx, followUp ?? "", overrides, payload.runId)
      }
      if (command === "triage" || command === "answer" || command === "issues") {
        const mode = command === "triage" ? "triage" : "answer"
        if (threadNumber) return handleIssue(ctx, threadNumber, mode, { overrides, followUp })
        const compiled = compileConfig(ctx.config, { mode: "issues", workspace: ctx.workspace })
        const result = await runWithPrompt(ctx, "issues", followUp || "Inspect the repository and answer.", compiled.content, overrides)
        return { answered: true, text: spoken(result) }
      }
      if (command === "autofix") {
        if (!threadNumber) return { skipped: true, reason: "autofix requires a workflow run id" }
        return handleWorkflowFailure(ctx, threadNumber)
      }
      // fix | test | docs | commands
      if (threadNumber) {
        const issue = await ctx.github.getIssue(ctx.repo, threadNumber).catch(() => null)
        const prefix = bot(ctx.config).commands?.prefix ?? "/bot"
        const cmdWord = command === "commands" ? "" : command
        const body = [prefix, cmdWord, requestText].filter(Boolean).join(" ")
        return handleComment(ctx, {
          body,
          actor: String(payload.actor ?? "opencode"),
          issueNumber: threadNumber,
          kind: issue?.pull_request ? "pull_request" : "issue",
          permission: "write",
          teams: [],
        })
      }
      const writes = command === "fix" || command === "test" || command === "docs"
      if (writes) return implementManual(ctx, followUp ?? `Run ${command} task.`, overrides, payload.runId)
      const compiled = compileConfig(ctx.config, { mode: "commands", workspace: ctx.workspace, writes: false })
      const result = await runWithPrompt(ctx, "commands", followUp || "Inspect the repository and answer.", compiled.content, overrides)
      return { answered: true, text: spoken(result) }
    }
    case "workflow_dispatch": {
      const command = payload.inputs?.command ?? "review"
      if (command === "review" && payload.inputs?.pr) {
        return reviewPullRequest(ctx, { prNumber: Number(payload.inputs.pr) })
      }
      if (payload.inputs?.issue) {
        return handleIssue(ctx, Number(payload.inputs.issue), command)
      }
      return { skipped: true }
    }
    default:
      return { skipped: true }
    }
  } finally {
    activeTraceMeta = previousMeta
  }
}
