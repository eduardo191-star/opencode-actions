import type { BotConfig, CommandInvocation } from "./config.js"
import { bot as botLayer } from "./config.js"

export const KNOWN_COMMANDS = [
  "review",
  "fix",
  "explain",
  "test",
  "docs",
  "describe",
  "triage",
  "answer",
  "merge",
  "close",
  "reopen",
  "label",
  "assign",
  "implement",
  "help",
  "stop",
] as const

export type KnownCommand = (typeof KNOWN_COMMANDS)[number]

const COMMAND_HELP: Record<KnownCommand, string> = {
  review: "Review the pull request (or a diff) and post findings.",
  fix: "Fix the reported problem and push a commit.",
  explain: "Explain what a file, diff or error means.",
  test: "Write or run tests for the change.",
  docs: "Update documentation for the change.",
  describe: "Rewrite the PR description from the actual diff.",
  triage: "Classify an issue: labels, severity and a plan.",
  answer: "Answer an issue question with repository context.",
  merge: "Merge the pull request (respects the merge permission).",
  close: "Close an issue or pull request.",
  reopen: "Reopen an issue or pull request.",
  label: "Add or remove labels: `label +bug -docs`.",
  assign: "Assign users: `assign @user1 @user2`.",
  implement: "Implement an issue from scratch and open a PR.",
  help: "Show this command list.",
  stop: "Cancel the current run.",
}

/** Strip a fenced code block so commands quoted inside diffs do not trigger. */
function stripFences(body: string) {
  return body.replace(/```[\s\S]*?```/g, "")
}

export function parseCommand(body: string, config: BotConfig): CommandInvocation | null {
  return parseInvocation(body, config)
}

export function parseInvocation(body: string, config: BotConfig): CommandInvocation | null {
  if (!body) return null
  const prefix = botLayer(config).commands?.prefix ?? "/bot"
  const cleaned = stripFences(body)
  const enabled = new Set(botLayer(config).commands?.enabled ?? KNOWN_COMMANDS)

  for (const line of cleaned.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.toLowerCase().startsWith(prefix.toLowerCase())) continue
    const rest = trimmed.slice(prefix.length).trim()
    if (!rest) continue
    // Support "/bot review" and "@bot review" style invocations.
    const [head = "", ...args] = rest.split(/\s+/)
    const command = head.replace(/^@/, "").toLowerCase()
    if (!enabled.has(command)) continue
    return {
      command,
      args,
      raw: trimmed,
      actor: "",
      source: "issue_comment",
    }
  }
  return null
}

export interface ActorContext {
  login: string
  permission: string | null
  teams: string[]
}

export function canRun(config: BotConfig, invocation: CommandInvocation, actor: ActorContext): { ok: boolean; reason?: string } {
  const admins = botLayer(config).commands?.admins ?? []
  if (admins.includes(actor.login)) return { ok: true }

  const allowUsers = botLayer(config).commands?.allow_users ?? []
  const allowTeams = botLayer(config).commands?.allow_teams ?? []

  if (allowUsers.length === 0 && allowTeams.length === 0) {
    const min = botLayer(config).commands?.min_permission ?? "write"
    const rank: Record<string, number> = { read: 0, triage: 1, write: 2, maintain: 3, admin: 4 }
    const have = rank[actor.permission ?? "none"] ?? -1
    if (have >= (rank[min] ?? 2)) return { ok: true }
    return { ok: false, reason: `\`${actor.login}\` needs \`${min}\` permission to use commands.` }
  }

  if (allowUsers.includes(actor.login)) return { ok: true }
  if (allowTeams.some((team) => actor.teams.includes(team))) return { ok: true }
  return { ok: false, reason: `\`${actor.login}\` is not in \`commands.allow_users\` / \`allow_teams\`.` }
}

export function helpText(config: BotConfig) {
  const prefix = botLayer(config).commands?.prefix ?? "/bot"
  const enabled = new Set(botLayer(config).commands?.enabled ?? KNOWN_COMMANDS)
  const lines = [`**Commands** — comment \`${prefix} <command>\` on an issue or PR.`, ""]
  for (const command of KNOWN_COMMANDS) {
    if (!enabled.has(command)) continue
    lines.push(`- \`${prefix} ${command}\` — ${COMMAND_HELP[command]}`)
  }
  return lines.join("\n")
}

/**
 * Extract file/line references such as `src/app.ts:42` from free text so the
 * agent can be pointed at the exact location a reviewer means.
 */
export function extractReferences(body: string) {
  const refs: { path: string; line?: number }[] = []
  const pattern = /(?:^|\s)([\w./-]+\.\w{1,6})(?::(\d+))?/g
  for (const match of body.matchAll(pattern)) {
    const path = match[1]
    if (!path) continue
    if (path.includes("/") || path.includes(".")) {
      refs.push({ path, line: match[2] ? Number(match[2]) : undefined })
    }
  }
  return refs
}
