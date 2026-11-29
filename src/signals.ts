/**
 * The small signals that make a bot feel present: a reaction while it works, an
 * emoji when it is done, and an issue closed when its pull request merges.
 *
 * GitHub Copilot never leaves an author guessing whether a request was heard. A
 * run takes minutes, and without an acknowledgement the comment looks ignored.
 * The reaction is the acknowledgement, and the emoji at the end is the receipt.
 */

import type { GitHub, RepoRef } from "./github.js"
import { SKIP_CI } from "./git.js"

/** What the bot reacts with, in order of meaning. */
export const REACTIONS = {
  /** Accepted: the request was understood and is running. */
  accepted: "eyes",
  /** Finished, with a change. */
  done: "+1",
  /** Finished, nothing to do or the request was refused. */
  nothing: "-1",
  /** Failed. */
  failed: "confused",
} as const

export type ReactionName = (typeof REACTIONS)[keyof typeof REACTIONS]

/**
 * React to a comment or issue.
 *
 * GitHub accepts a fixed set of reaction names; anything else is a 422, which is
 * why the set is enumerated rather than free text. A failure is swallowed: a
 * missing reaction must never fail the work the reaction was acknowledging.
 */
export async function react(
  github: GitHub,
  repo: RepoRef,
  subject: { kind: "issue" | "comment" | "pull"; number: number; commentId?: number },
  reaction: ReactionName,
) {
  const path =
    subject.kind === "comment"
      ? `/repos/${repo.owner}/${repo.repo}/issues/comments/${subject.commentId}/reactions`
      : `/repos/${repo.owner}/${repo.repo}/issues/${subject.number}/reactions`
  return github.post(path, { content: reaction }).catch(() => null)
}

/** Pull requests and issues share the same issue-number space. */
export function subjectFor(input: { commentId?: number; number: number; isPull?: boolean }) {
  if (input.commentId) return { kind: "comment" as const, number: input.number, commentId: input.commentId }
  return { kind: input.isPull ? ("pull" as const) : ("issue" as const), number: input.number }
}

/**
 * Close the issue a pull request belongs to, when the pull request closes it.
 *
 * GitHub does this itself for `Closes #n` in a merged PR body, but only for the
 * default branch and only when the body was written correctly. Doing it
 * explicitly covers the cases GitHub skips: a bot-written body, a merge into a
 * release branch, and a PR whose body a person edited.
 */
export async function closeLinkedIssues(
  github: GitHub,
  repo: RepoRef,
  pull: { number: number; body?: string | null; title?: string },
) {
  const numbers = new Set<number>()
  const text = `${pull.title ?? ""}\n${pull.body ?? ""}`
  for (const match of text.matchAll(/\b(?:closes|fixes|resolves|refs)\s+#(\d+)/gi)) {
    numbers.add(Number(match[1]))
  }
  for (const match of text.matchAll(/\/issues\/(\d+)/g)) numbers.add(Number(match[1]))

  if (!numbers.size) return { closed: [] as number[] }

  const closed: number[] = []
  for (const number of numbers) {
    const issue = await github.getIssue(repo, number).catch(() => null)
    // Never close a pull request by mistake: they share the number space.
    if (!issue || issue.pull_request || issue.state === "closed") continue
    await github.updateIssue(repo, number, {
      state: "closed",
      state_reason: "completed",
    })
    await github
      .comment(repo, number, `Closed by #${pull.number}, which is merged.`)
      .catch(() => {})
    closed.push(number)
  }
  return { closed }
}

/**
 * Announce a merge inside the pull request, so the thread ends with a result
 * rather than a merge commit nobody reads.
 */
export async function commentMerge(
  github: GitHub,
  repo: RepoRef,
  pullNumber: number,
  detail: { sha?: string; method?: string; issues: number[] },
) {
  const issues = detail.issues.length ? `\n\nCloses ${detail.issues.map((n) => `#${n}`).join(", ")}.` : ""
  const body = `Merged${detail.method ? ` with ${detail.method}` : ""}${detail.sha ? ` as ${detail.sha.slice(0, 7)}` : ""}.${issues}`
  return github.comment(repo, pullNumber, body).catch(() => null)
}

/**
 * Merge, and when GitHub refuses because the branch is behind or conflicting,
 * say exactly which, because "merge failed" tells the author nothing.
 *
 * A conflict is not something a merge call can resolve: the branch has to be
 * updated and the conflict committed. Returning the reason lets the caller run
 * that step instead of retrying the same merge.
 */
export async function mergeWithReason(
  github: GitHub,
  repo: RepoRef,
  pullNumber: number,
  method: "merge" | "squash" | "rebase" = "squash",
) {
  const pull = await github.getPull(repo, pullNumber)
  if (pull.merged) return { merged: true, already: true, sha: pull.merge_commit_sha ?? undefined }

  const mergeable = pull.mergeable
  const state = pull.mergeable_state
  if (mergeable === false || state === "dirty") {
    return { merged: false, conflict: true, reason: "the branch has conflicts with its base" }
  }
  if (state === "behind") {
    return { merged: false, behind: true, reason: "the branch is behind its base and needs an update" }
  }
  if (state === "blocked") {
    return { merged: false, blocked: true, reason: "a required check or review has not passed" }
  }

  try {
    const result = await github.mergePull(repo, pullNumber, {
      merge_method: method,
      commit_title: `${pull.title} (#${pullNumber})`,
      // A merge the bot performed is still a push. Without the marker it starts
      // every workflow the target branch listens to, which is exactly the history
      // a person did not ask for.
      commit_message: SKIP_CI,
    })
    return { merged: Boolean(result?.merged), sha: result?.sha, method }
  } catch (error: any) {
    // A 405 carries GitHub's own explanation, usually the conflict or the check.
    return { merged: false, reason: error?.body?.split("\n")[0] ?? error?.message ?? "merge refused" }
  }
}
