/**
 * Task payloads sent to the agent.
 *
 * The bot contributes the data (the diff, the issue, the command) and the JSON
 * contract that lets it post a review, a description or a reply. It does not
 * add a persona, standing rules, method or repository instructions: the agent
 * prompt, instructions and skills belong to OpenCode.
 */

/**
 * Review contract. Findings are structured JSON so the bot can post valid
 * inline comments (GitHub rejects comments on lines outside the diff).
 */
export const REVIEW_SCHEMA = `{
  "summary": "string",
  "verdict": "APPROVE | COMMENT | REQUEST_CHANGES",
  "findings": [
    {
      "path": "string",
      "line": "number",
      "severity": "critical | high | medium | low | info",
      "title": "string",
      "body": "string",
      "suggestion": "string | null"
    }
  ],
  "strengths": ["string"]
}`

export function reviewPrompt(input: {
  repo: string
  prNumber: number
  title: string
  author: string
  base: string
  head: string
  filesSummary: string
  diffDigest: string
  facts?: string
}): string {
  return `# Pull request review

Repository: ${input.repo}
Pull request: #${input.prNumber} — ${input.title}
Author: ${input.author}
Base → head: ${input.base} → ${input.head}
${input.facts ? `\nRepository: ${input.facts}\n` : ""}
## Files in this change

${input.filesSummary}

## Diff

\`\`\`diff
${input.diffDigest}
\`\`\`

## Result

\`$OPENCODE_RESULT_FILE\`

\`\`\`json
${REVIEW_SCHEMA}
\`\`\`
`
}

export const ISSUE_SCHEMA = `{
  "summary": "string",
  "severity": "critical | high | medium | low",
  "labels": ["string"],
  "answer": "string",
  "plan": ["string"],
  "files": ["string"],
  "reproducible": "yes | no | unknown",
  "needs_info": "string | null",
  "commit_message": "string"
}`

export function issuePrompt(input: {
  repo: string
  number: number
  title: string
  body: string
  labels: string[]
  comments: string
  facts?: string
  mode: "triage" | "answer" | "implement"
}): string {
  return `# Issue #${input.number}: ${input.title}

Repository: ${input.repo}
Labels: ${input.labels.join(", ") || "none"}
${input.facts ? `Repository: ${input.facts}` : ""}

## Issue body

${input.body || "(empty)"}

## Discussion

${input.comments || "(no comments)"}

## Result

\`$OPENCODE_RESULT_FILE\`

\`\`\`json
${ISSUE_SCHEMA}
\`\`\`
`
}

export const AUTOFIX_SCHEMA = `{
  "diagnosis": "string",
  "fixable": "boolean",
  "changes": ["string"],
  "commit_message": "string",
  "summary": "string",
  "explanation": "string"
}`

export function autofixPrompt(input: {
  repo: string
  runUrl: string
  workflow: string
  branch: string
  sha: string
  failedJobs: string
  logExcerpt: string
  workflowFile: string | null
}): string {
  return `# Failing GitHub Actions workflow

Repository: ${input.repo}
Workflow: ${input.workflow}
Branch: ${input.branch} @ ${input.sha}
Run: ${input.runUrl}

## Failed jobs

${input.failedJobs}

## Log excerpt (tail of the failing steps)

\`\`\`text
${input.logExcerpt}
\`\`\`

${input.workflowFile ? `## Workflow file\n\n\`\`\`yaml\n${input.workflowFile}\n\`\`\`\n` : ""}
## Result

\`$OPENCODE_RESULT_FILE\`

\`\`\`json
${AUTOFIX_SCHEMA}
\`\`\`
`
}

export function commandPrompt(input: {
  command: string
  args: string[]
  repo: string
  target: string
  actor: string
  body: string
  context: string
}): string {
  return `# Maintainer command

Repository: ${input.repo}
Target: ${input.target}
Requested by: @${input.actor}
Command: \`${input.command} ${input.args.join(" ")}\`

## What the maintainer wrote

${input.body}

## Repository context

${input.context}
`
}

export function describePrompt(input: {
  repo: string
  prNumber: number
  base: string
  head: string
  currentBody: string
  title: string
}) {
  return `# Pull request description

Repository: ${input.repo}
Pull request: #${input.prNumber} — ${input.title}
Diff: \`git diff ${input.base}...${input.head}\`

Current description:

${input.currentBody || "(empty)"}
`
}

/** A short reply when the agent was asked something conversational. */
export function replyPrompt(input: { question: string; context: string }) {
  return `# Question

${input.question}

## Context

${input.context}
`
}
