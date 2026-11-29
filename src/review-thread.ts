import { GitHub, type RepoRef } from "./github.js"
import { parseInvocation } from "./commands.js"

/**
 * Review-thread handling.
 *
 * GitHub Copilot's most used behaviour is not the initial review: it is
 * answering on the line the author is already looking at. That happens on
 * `pull_request_review_comment`, where the payload carries the diff hunk, the
 * file and the line, so the agent needs none of it reconstructed.
 *
 * Two modes:
 *   - a bare reply (no command) is answered in the thread with context;
 *   - `/bot fix` applies the change and commits it to the head branch.
 */

export interface ReviewCommentContext {
  github: GitHub
  repo: RepoRef
  /** Repository-relative file the comment is attached to. */
  path: string
  /** Line on the side GitHub reports. */
  line: number
  /** The hunk GitHub includes, which is enough to reason without a checkout. */
  diffHunk: string
  /** Body of the comment that started the thread. */
  body: string
  /** Body of the root comment when this is a reply. */
  threadBody?: string
  author: string
  pullNumber: number
  /** Comment id, used to reply in the same thread. */
  commentId: number
}

/**
 * Build the prompt for a review-thread reply. The hunk is the whole point: it
 * pins the model to the exact lines instead of letting it re-read the file and
 * answer about a different revision.
 */
export function reviewThreadPrompt(input: ReviewCommentContext): string {
  return `# Task: answer a review comment

Repository: ${input.repo.owner}/${input.repo.repo}
Pull request: #${input.pullNumber}
File: \`${input.path}\`
Line: ${input.line}
Commented by: @${input.author}

## The comment

${input.body}

${input.threadBody && input.threadBody !== input.body ? `## Earlier in this thread\n\n${input.threadBody}\n` : ""}

## The exact lines GitHub reports

\`\`\`diff
${input.diffHunk}
\`\`\`

## Goal

Answer the question about these lines. If the comment asserts a bug, check the
surrounding code in the checkout before agreeing or disagreeing: the hunk alone
does not prove the surrounding behaviour.

- If a change is needed, say precisely what and where.
- If the comment is wrong, say why, with the code that shows it.
- If a \`\`\`suggestion block would express the fix exactly, include one; it
  becomes a one-click button.
- Do not restate the comment. Do not pad.

Keep it under 200 words unless the change genuinely needs more.`
}

/**
 * Reply inside a review-comment thread.
 *
 * Using `in_reply_to` keeps the answer attached to the line instead of opening
 * a detached issue comment the author will never associate with the diff.
 */
export async function replyToReviewThread(input: {
  github: GitHub
  repo: RepoRef
  pullNumber: number
  commentId: number
  body: string
}) {
  return input.github.post(
    `/repos/${input.repo.owner}/${input.repo.repo}/pulls/${input.pullNumber}/comments/${input.commentId}/replies`,
    { body: input.body },
  )
}

/** True when a review comment asks the bot to change the code rather than explain it. */
export function wantsFix(body: string, configured: string[] = ["fix", "change", "apply", "implement"]) {
  const invocation = parseInvocation(body, { version: 1 } as any)
  if (invocation && ["fix", "implement"].includes(invocation.command)) return true
  const lower = body.toLowerCase()
  return configured.some((word) => new RegExp(`\\b${word}\\b`, "i").test(lower))
}

/**
 * Collect the conversation above a review comment so a reply has context.
 * GitHub returns comments in creation order per pull request.
 */
export async function threadContext(input: {
  github: GitHub
  repo: RepoRef
  pullNumber: number
  commentId: number
  inReplyToId?: number | null
}) {
  const all = await input.github.paginate<any>(
    `/repos/${input.repo.owner}/${input.repo.repo}/pulls/${input.pullNumber}/comments?per_page=100`,
    3,
  )
  const root = input.inReplyToId ?? input.commentId
  return all
    .filter((comment) => comment.id === root || comment.in_reply_to_id === root)
    .map((comment) => `@${comment.user.login}: ${comment.body}`)
    .join("\n\n")
}
