#!/usr/bin/env node
/**
 * Writes the GitHub Actions job summary.
 *
 * Reads the JSON the CLI printed and renders a compact, TUI-like report:
 * verdict, findings table, tool usage, model, cost and duration.
 */
import { readFileSync, appendFileSync } from "node:fs"

interface Finding {
  severity: string
  path: string
  line: number
  title: string
}

const output = process.argv[2] ?? ""
let result: any = null
try {
  result = JSON.parse(output)
} catch {
  const file = process.argv[3]
  if (file) {
    try {
      result = JSON.parse(readFileSync(file, "utf8"))
    } catch {
      result = null
    }
  }
}

const summaryPath = process.env.GITHUB_STEP_SUMMARY
if (!summaryPath) process.exit(0)

const lines: string[] = []
lines.push("## 🤖 opencode", "")

if (!result) {
  lines.push("_No structured result was produced._")
} else if (result.skipped) {
  lines.push(`⏭️ Skipped${result.reason ? `: ${result.reason}` : "."}`)
} else if (result.rejected) {
  lines.push(`🚫 Rejected: ${result.rejected}`)
} else if (result.review) {
  const review = result.review
  const findings: Finding[] = review.findings ?? []
  // `posted` is the verdict, not the GitHub review state: every review is sent as
  // COMMENT, so the icon must not imply a block that does not exist.
  const icon = result.posted === "APPROVE" ? "✅" : result.posted === "REQUEST_CHANGES" ? "🚧" : "💬"
  lines.push(`${icon} **${result.posted ?? "COMMENT"}**`, "")
  lines.push(review.summary ?? "", "")

  if (findings.length) {
    lines.push("| Severity | Location | Finding |", "|---|---|---|")
    for (const finding of findings) {
      const badge =
        finding.severity === "critical"
          ? "🟥 critical"
          : finding.severity === "high"
            ? "🟧 high"
            : finding.severity === "medium"
              ? "🟨 medium"
              : finding.severity === "low"
                ? "🟦 low"
                : "⬜ info"
      lines.push(`| ${badge} | \`${finding.path}:${finding.line}\` | ${escapeCell(finding.title)} |`)
    }
    lines.push("")
    lines.push(`${result.inline ?? 0} inline comment(s) with \`suggestion\` blocks were posted.`)
  } else {
    lines.push("_No findings._")
  }
  lines.push("", metrics(result))
} else if (result.fixable !== undefined) {
  lines.push(result.fixable ? "🔧 **Autofix prepared**" : "🧩 **Manual fix required**", "")
  if (result.diagnosis) lines.push(result.diagnosis)
  if (result.pr) lines.push("", `Pull request: #${result.pr}`)
} else if (result.implemented) {
  lines.push("🛠️ **Implementation pushed**", "")
  if (result.pr) lines.push(`Pull request: #${result.pr}`)
} else {
  lines.push("✅ Completed", "", "```json", JSON.stringify(result, null, 2).slice(0, 2000), "```")
}

if (result?.stats) lines.push("", metrics(result))

function metrics(value: any) {
  const bits: string[] = []
  if (value.model) bits.push(`model \`${value.model}\``)
  if (typeof value.cost === "number") bits.push(`$${value.cost.toFixed(4)}`)
  if (value.tokens) bits.push(`${value.tokens.input ?? 0} in / ${value.tokens.output ?? 0} out`)
  if (value.durationMs) bits.push(`${(value.durationMs / 1000).toFixed(1)}s`)
  return bits.length ? `<sub>${bits.join(" · ")}</sub>` : ""
}

function escapeCell(text: string) {
  return String(text).replace(/\|/g, "\\|").replace(/\n/g, " ")
}

appendFileSync(summaryPath, lines.join("\n") + "\n")
