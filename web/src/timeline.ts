/**
 * Drawing a run: the part that has to be readable.
 *
 * The rules come from the terminal renderer in `src/runner.ts`, which was written
 * for the same job and learned the same lessons:
 *
 *   - reasoning is shown, dimmed. It is the only record of *why* a tool was
 *     called, and a run that failed without it is a mystery.
 *   - a tool call is one line; its output is folded and truncated. A `grep` across
 *     a monorepo is megabytes and pasting it buries the line that explains it.
 *   - the answer is separated from the narration. Text between tool calls is the
 *     model thinking out loud; text after the last one is what it concluded.
 *   - the step summary carries tokens, cache and cost, because "which model is
 *     worth it" is the question a person opens this page to answer.
 */

import type { StoredTraceEvent, TokenCounts, ToolPayload } from "@shared/protocol"

/** A tool call paired with its output, which the API stores as two events. */
export interface TimelineEntry {
  kind: "step" | "reasoning" | "text" | "tool" | "note" | "error"
  key: string
  at: string
  /** For a step. */
  agent?: string
  model?: string
  reason?: string
  cost?: number
  tokens?: TokenCounts
  /** For prose and reasoning. */
  text?: string
  /** For a tool. */
  tool?: ToolPayload
  /** The output that followed the tool, if any. */
  output?: string
  outputError?: string
  /** The diff an editing tool produced, rendered as one. */
  diff?: string
  diffTruncated?: number
  /** True when the text block is the run's answer rather than narration. */
  isAnswer?: boolean
}

/**
 * Group stored events into what the page renders.
 *
 * The only real work is attaching each `tool_output` to the `tool` before it —
 * that pairing is what lets the UI fold output under its call instead of printing
 * two unrelated blocks.
 */
export function buildTimeline(events: StoredTraceEvent[]): TimelineEntry[] {
  const entries: TimelineEntry[] = []
  // Reverse scan to mark the text after the last tool as the answer, matching
  // what the runner does when it decides what to post.
  let lastToolIndex = -1
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]!.kind === "tool") {
      lastToolIndex = i
      break
    }
  }

  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!

    switch (event.kind) {
      case "step": {
        entries.push({
          kind: "step",
          key: `${event.seq}`,
          at: event.at,
          agent: event.payload.agent,
          model: event.payload.model,
          reason: event.payload.reason,
          cost: event.payload.cost,
          tokens: event.payload.tokens,
        })
        break
      }
      case "reasoning":
      case "text": {
        entries.push({
          kind: event.kind,
          key: `${event.seq}`,
          at: event.at,
          text: event.payload.text,
          ...(event.kind === "text" ? { isAnswer: i > lastToolIndex } : {}),
        })
        break
      }
      case "tool": {
        // The output event is the next one when the runner sent a pair.
        const next = events[i + 1]
        const paired = next && next.kind === "tool_output"
        entries.push({
          kind: "tool",
          key: `${event.seq}`,
          at: event.at,
          tool: event.payload,
          ...(event.payload.diff ? { diff: event.payload.diff, diffTruncated: event.payload.truncated } : {}),
          ...(paired ? { output: (next.payload as { text?: string }).text, outputError: (next.payload as { error?: string }).error } : {}),
        })
        if (paired) i += 1
        break
      }
      case "tool_output": {
        // Unpaired: no call before it, which happens when a batch was split.
        entries.push({ kind: "note", key: `${event.seq}`, at: event.at, text: (event.payload as { text?: string }).text ?? "" })
        break
      }
      case "note": {
        entries.push({ kind: "note", key: `${event.seq}`, at: event.at, text: event.payload.text })
        break
      }
      case "error": {
        entries.push({ kind: "error", key: `${event.seq}`, at: event.at, text: event.payload.message })
        break
      }
      case "summary": {
        // Folded into the run header instead of the timeline: it repeats numbers
        // that are already shown per step.
        break
      }
    }
  }

  return entries
}

/**
 * A tool call as one line: an icon, a name, and the one argument that identifies it.
 *
 * Mirrors `describeTool` in the runner. The duplication is deliberate: the bot
 * needs it while it runs and the page needs it when it renders, and they are
 * deployed separately, so sharing a module would mean publishing the bot to fix a
 * label in the UI. A test asserts the two agree on the built-in names.
 */
export function describeTool(name: string, input: Record<string, unknown>): { icon: string; title: string; detail?: string } {
  const pick = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = input[key]
      if (typeof value === "string" && value.trim()) return value
    }
    return undefined
  }

  switch (name) {
    case "shell":
    case "bash":
      return { icon: "⌘", title: "Run", detail: truncate(pick("command", "cmd") ?? "", 140) }
    case "read":
      return { icon: "→", title: "Read", detail: pick("filePath", "path") }
    case "write":
      return { icon: "←", title: "Write", detail: pick("filePath", "path") }
    case "edit":
      return { icon: "±", title: "Edit", detail: pick("filePath", "path") }
    case "patch":
      return { icon: "±", title: "Patch", detail: pick("filePath", "path") }
    case "grep":
      return { icon: "✱", title: "Grep", detail: truncate(pick("pattern") ?? "", 100) }
    case "glob":
      return { icon: "✱", title: "Find", detail: truncate(pick("pattern") ?? "", 100) }
    case "list":
      return { icon: "→", title: "List", detail: pick("path") }
    case "webfetch":
      return { icon: "%", title: "Fetch", detail: truncate(pick("url") ?? "", 100) }
    case "task":
      return { icon: "◷", title: "Agent", detail: truncate(pick("description", "prompt") ?? "", 100) }
  }

  // MCP tools arrive as `<server>_<tool>`, which is also how the permission rules
  // name them. Only after the built-in names: `something_new` is an unknown tool,
  // not the tool `new` of the server `something`, and guessing wrongly makes the
  // log confidently wrong.
  const mcp = name.match(/^([a-z]+)_([a-z_]+)$/i)
  // A known server, listed explicitly. `something_new` matches the shape and is
  // not an MCP tool, and rendering it as `something:new` is a confident lie in a
  // place someone is reading to find out what went wrong.
  const KNOWN_SERVERS: Record<string, string> = { github: "⌥", filesystem: "≡", thinking: "💭", memory: "◇" }
  if (mcp && KNOWN_SERVERS[(mcp[1] ?? "").toLowerCase()]) {
    const server = (mcp[1] ?? "").toLowerCase()
    const tool = (mcp[2] ?? "").replaceAll("_", " ")
    const icon = KNOWN_SERVERS[server]!
    const detail =
      pick("path", "filePath", "pattern", "query", "url", "command", "name", "title", "id") ??
      (Object.values(input).find((value) => typeof value === "string") as string | undefined)
    return { icon, title: `${server}:${tool}`, ...(detail ? { detail: truncate(detail, 110) } : {}) }
  }

  return { icon: "⚙", title: name }
}

function truncate(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat
}

/** `12.3k`, `1.2M` — the same scale the terminal log uses, so the numbers match. */
export function compact(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.round(value))
}

/** How long a run took, in the largest unit that is still readable. */
export function duration(ms: number | null): string {
  if (!ms || ms < 0) return "—"
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return `${minutes}m ${seconds}s`
}

/** A cost that reads as "free" rather than `$0.0000` for a local model. */
export function cost(usd: number | null): string {
  if (usd === null || usd === 0) return "free"
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  return `$${usd.toFixed(2)}`
}

/**
 * Which part of the trace is the answer.
 *
 * A run's answer is the text after its last tool call; when it never called one,
 * all of its text is the answer. Recomputing it here rather than trusting an
 * `isAnswer` flag keeps a trace that was stored in two batches consistent.
 */
export function answerOf(entries: TimelineEntry[]): string {
  let lastTool = -1
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]!.kind === "tool") {
      lastTool = i
      break
    }
  }
  const texts = entries.filter((entry, index) => entry.kind === "text" && index > lastTool).map((entry) => entry.text ?? "")
  return texts.join("").trim()
}
