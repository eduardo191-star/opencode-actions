import type { BotConfig } from "./config.js"
import { bot } from "./config.js"

const SEVERITY_ORDER = ["critical", "high", "medium", "low", "info"] as const
export type Severity = (typeof SEVERITY_ORDER)[number]
/** The plain-language name for the scale: critical, high, medium, low, info. */
export type SemanticSeverity = Severity

export function severityRank(severity: string) {
  const index = SEVERITY_ORDER.indexOf(severity as Severity)
  return index === -1 ? SEVERITY_ORDER.length : index
}

export interface Finding {
  path: string
  line: number
  severity: Severity
  title: string
  body: string
  suggestion?: string | null
}

export interface ReviewResult {
  summary: string
  verdict: "APPROVE" | "COMMENT" | "REQUEST_CHANGES"
  findings: Finding[]
  strengths?: string[]
}

export function header(config: BotConfig, subtitle?: string) {
  const name = bot(config).name ?? "opencode"
  const emoji = bot(config).emoji ?? "🤖"
  return subtitle ? `### ${emoji} ${name} — ${subtitle}` : `### ${emoji} ${name}`
}

export function badge(severity: Severity) {
  switch (severity) {
    case "critical":
      return "🟥 **critical**"
    case "high":
      return "🟧 **high**"
    case "medium":
      return "🟨 **medium**"
    case "low":
      return "🟦 **low**"
    default:
      return "⬜ **info**"
  }
}

export function verdictLine(verdict: ReviewResult["verdict"]) {
  switch (verdict) {
    case "APPROVE":
      return "✅ **Nothing blocking** — no findings worth holding the merge for."
    case "REQUEST_CHANGES":
      // The review is always posted as COMMENT, so nothing here blocks a merge.
      // Saying "changes requested" would describe a state the pull request is
      // not in, and read as a gate the bot does not have.
      return "🚧 **Worth fixing before merge** — suggestions are inline, nothing is blocked."
    default:
      return "💬 **Review complete** — comments below are non-blocking."
  }
}

export function reviewSummaryBody(config: BotConfig, review: ReviewResult, meta: { model?: string; cost?: number; durationMs?: number }) {
  const counts = new Map<Severity, number>()
  for (const finding of review.findings) counts.set(finding.severity, (counts.get(finding.severity) ?? 0) + 1)
  const parts: string[] = []
  for (const severity of SEVERITY_ORDER) {
    const count = counts.get(severity)
    if (count) parts.push(`${count} ${severity}`)
  }

  const lines = [
    header(config, "review"),
    "",
    verdictLine(review.verdict),
    "",
    review.summary.trim(),
  ]

  if (parts.length) {
    lines.push("", `**Findings:** ${parts.join(" · ")}`)
  }

  if (review.findings.length) {
    lines.push("", "<details><summary>All findings</summary>", "")
    for (const finding of review.findings) {
      const title = `${badge(finding.severity)} \`${finding.path}:${finding.line}\` — ${finding.title}`
      lines.push(`- ${title}`)
    }
    lines.push("", "</details>")
  }

  if (review.strengths?.length) {
    lines.push("", "<details><summary>What works well</summary>", "")
    for (const strength of review.strengths) lines.push(`- ${strength}`)
    lines.push("", "</details>")
  }

  lines.push("", footer(config, meta))
  return lines.join("\n")
}

export function footer(config: BotConfig, meta: { model?: string; cost?: number; durationMs?: number; runUrl?: string; branch?: string; actor?: string; command?: string }) {
  const bits: string[] = []
  if (meta.model) bits.push(`\`${meta.model}\``)
  if (meta.cost !== undefined) bits.push(`$${meta.cost.toFixed(3)}`)
  if (meta.durationMs !== undefined) bits.push(`${(meta.durationMs / 1000).toFixed(0)}s`)
  const name = bot(config).name ?? "opencode"
  return `<sub>${bits.length ? bits.join(" · ") + " · " : ""}${name} · [commands](${commandHelpUrl(config)}) · re-run with \`${bot(config).commands?.prefix ?? "/bot"} review\`</sub>`
}

function commandHelpUrl(_config: BotConfig) {
  return "https://github.com/eduardo191-star/opencode-actions#commands"
}

/** Inline comment body for a single finding. */
export function findingBody(config: BotConfig, finding: Finding) {
  const lines = [`${badge(finding.severity)} ${finding.title}`, "", finding.body.trim()]
  if (finding.suggestion) {
    lines.push("", "```suggestion", finding.suggestion.replace(/\n$/, ""), "```")
  }
  lines.push("", `<sub>${bot(config).name ?? "opencode"}</sub>`)
  return lines.join("\n")
}

export function issueTriageBody(
  config: BotConfig,
  result: { summary: string; severity: string; labels: string[]; answer: string; plan: string[]; files: string[]; reproducible: string; needs_info: string | null },
  meta: { model?: string; cost?: number },
) {
  const lines = [header(config, "triage"), "", result.summary.trim()]

  lines.push("", `**Severity:** ${badge(result.severity as Severity)} · **Reproducible:** ${result.reproducible}`)

  if (result.plan.length) {
    lines.push("", "**Plan**", "")
    result.plan.forEach((step, index) => lines.push(`${index + 1}. ${step}`))
  }

  if (result.files.length) {
    lines.push("", "**Files involved**", "")
    for (const file of result.files) lines.push(`- \`${file}\``)
  }

  if (result.answer.trim()) lines.push("", "---", "", result.answer.trim())
  if (result.needs_info) lines.push("", `> **Needs info:** ${result.needs_info}`)

  if (result.labels.length) lines.push("", `<sub>Suggested labels: ${result.labels.map((l) => `\`${l}\``).join(" ")}</sub>`)
  lines.push("", footer(config, meta))
  return lines.join("\n")
}

export function autofixBody(
  config: BotConfig,
  result: { diagnosis: string; fixable: boolean; summary: string; explanation: string; commit_message: string },
  meta: { runUrl: string; branch: string },
) {
  const lines = [
    header(config, "workflow autofix"),
    "",
    `Run: ${meta.runUrl}`,
    `Branch: \`${meta.branch}\``,
    "",
    "**Diagnosis**",
    "",
    result.diagnosis.trim(),
  ]
  if (result.fixable) {
    lines.push("", "**Fix**", "", result.explanation.trim(), "", `Commit: \`${result.commit_message}\``)
  } else {
    lines.push("", "> This failure cannot be fixed automatically. A manual change is required.")
  }
  lines.push("", footer(config, meta))
  return lines.join("\n")
}

export function commandReplyBody(config: BotConfig, text: string, meta: { actor: string; command: string }) {
  const lines = [header(config, `\`${meta.command}\``), "", text.trim(), "", footer(config, meta)]
  return lines.join("\n")
}

/**
 * A reply that has structure to collapse into.
 *
 * The model's JSON result carries the parts a reader wants in an order they can
 * scan — what it concluded, what changed, which files — and `text` is only the
 * fallback when the JSON is missing. A wall of prose from a long run reads as
 * noise; sections read as an answer.
 */
export function structuredReplyBody(
  config: BotConfig,
  parts: {
    command: string
    summary?: string
    /** One line per change, as the model wrote them. */
    changes?: string[]
    /** Verification the model ran, if it said. */
    tests?: string
    /** Files the pass touched, from the commit. */
    files?: { filename: string; additions: number; deletions: number; status: string }[]
    /** What the model said, when there is no JSON summary. */
    text?: string
    branch?: string
    pr?: number
  },
  meta: { actor: string; command: string; model?: string; cost?: number; durationMs?: number },
) {
  const lines: string[] = [header(config, `\`${parts.command}\``), ""]

  const summary = (parts.summary ?? parts.text ?? "").trim()
  if (summary) {
    lines.push(summary.length > 1200 ? `${summary.slice(0, 1200)}…` : summary, "")
  }

  if (parts.branch) {
    const pr = parts.pr ? ` [#${parts.pr}](${pullUrl(parts.branch, parts.pr)})` : ""
    lines.push(`**Branch:** \`${parts.branch}\`${pr}`, "")
  }

  if (parts.changes?.length) {
    lines.push("### What changed", "", ...parts.changes.map((change) => `- ${change}`), "")
  }

  if (parts.files?.length) {
    lines.push("### Files", "", ...parts.files.slice(0, 12).map((file) => `- \`${file.filename}\` (+${file.additions}/−${file.deletions})`))
    if (parts.files.length > 12) lines.push(`- … ${parts.files.length - 12} more`)
    lines.push("")
  }

  if (parts.tests) {
    lines.push("### Verification", "", parts.tests, "")
  }

  lines.push(footer(config, { ...meta, ...(parts.branch ? { branch: parts.branch } : {}) }))
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()
}

function pullUrl(branch: string, number: number) {
  const repo = process.env.GITHUB_REPOSITORY ?? ""
  return repo ? `https://github.com/${repo}/pull/${number}` : `#${number}`
}

export function errorBody(config: BotConfig, message: string, hint?: string) {
  const lines = [header(config, "run failed"), "", "```", message.trim().slice(0, 3000), "```"]
  if (hint) lines.push("", `> ${hint}`)
  return lines.join("\n")
}

/** Collapse a huge diff into a digest that fits a prompt. */
export function diffDigest(files: { filename: string; patch?: string; additions: number; deletions: number; status: string }[], limit = 60_000) {
  const chunks: string[] = []
  let total = 0
  for (const file of files) {
    if (!file.patch) continue
    const block = `diff --git a/${file.filename} b/${file.filename}\n${file.patch}\n`
    if (total + block.length > limit) {
      chunks.push(`... (${files.length - chunks.length} more files omitted from this digest; read them with git)`)
      break
    }
    chunks.push(block)
    total += block.length
  }
  return chunks.join("\n")
}

export function filesSummary(files: { filename: string; additions: number; deletions: number; status: string }[]) {
  return files
    .map((file) => `- \`${file.filename}\` (${file.status}, +${file.additions}/-${file.deletions})`)
    .join("\n")
}
