/**
 * The CLI's NDJSON events, turned into the dashboard's trace events.
 *
 * These are two different vocabularies for the same facts, and the translation is
 * deliberately in one small function because it is the only place that has to
 * know both:
 *
 *   - `packages/cli/src/run/noninteractive.ts` emits `step_start`, `text`,
 *     `reasoning`, `tool_use`, `step_finish`, `background_wait`, `retry`, `error`.
 *   - `web/shared/protocol.ts` stores `step`, `text`, `reasoning`, `tool`,
 *     `tool_output`, `note`, `summary`, `error`.
 *
 * Keeping it a plain function (no I/O, no state) makes it testable against
 * recorded event samples, which is how the shape mismatches of the past were
 * found and how the next one will be.
 */

import type { TraceEvent } from "./protocol.js"

/** Truncation budget per field. A `grep` across a monorepo is megabytes. */
const MAX_TEXT = 16_000
const MAX_OUTPUT = 8_000

function clip(text: string, limit = MAX_TEXT): { text: string; truncated?: number } {
  if (text.length <= limit) return { text }
  return { text: text.slice(0, limit), truncated: text.length - limit }
}

/**
 * Convert one CLI event, or return null when it carries nothing worth storing.
 *
 * `tool_use` becomes two events: the call and its output. They are separate
 * because the call is what a reader scans and the output is what they open, and
 * storing them together means every render has to split them again.
 */
export function toTrace(event: Record<string, unknown>): TraceEvent[] {
  const part = (event.part ?? {}) as Record<string, any>

  switch (event.type) {
    case "step_start": {
      const snapshot = part.snapshot ?? {}
      return [
        {
          kind: "step",
          payload: {
            agent: snapshot.agent,
            model: snapshot.model?.id ?? snapshot.model?.modelID,
          },
        },
      ]
    }

    case "step_finish": {
      const tokens = part.tokens ?? {}
      return [
        {
          kind: "step",
          payload: {
            reason: part.reason,
            cost: Number(part.cost ?? 0),
            tokens: {
              input: Number(tokens.input ?? 0),
              output: Number(tokens.output ?? 0),
              reasoning: Number(tokens.reasoning ?? 0),
              cacheRead: Number(tokens.cache?.read ?? 0),
              cacheWrite: Number(tokens.cache?.write ?? 0),
            },
          },
        },
      ]
    }

    case "text": {
      const text = String(part.text ?? "")
      if (!text.trim()) return []
      return [{ kind: "text", payload: clip(text) }]
    }

    case "reasoning": {
      const text = String(part.text ?? "")
      if (!text.trim()) return []
      return [{ kind: "reasoning", payload: clip(text) }]
    }

    case "tool_use": {
      const state = (part.state ?? {}) as Record<string, any>
      const name = String(part.tool ?? "tool")
      // `edit`, `write` and `patch` carry the change in `state.metadata.diff`;
      // storing it means the trace page can show what was written instead of the
      // fact that something was.
      const metadata = (state.metadata ?? {}) as Record<string, unknown>
      const diff = typeof metadata.diff === "string" && metadata.diff.trim() ? clip(metadata.diff, MAX_OUTPUT) : undefined
      const events: TraceEvent[] = [
        {
          kind: "tool",
          payload: {
            name,
            input: (state.input ?? {}) as Record<string, unknown>,
            status: state.status === "error" ? "error" : "completed",
            ...(state.status === "error" && state.error?.message ? { error: clip(String(state.error.message), 2000).text } : {}),
            ...(diff ? { diff: diff.text, truncated: diff.truncated } : {}),
          },
        },
      ]

      if (state.status === "error" && state.error?.message) {
        events.push({ kind: "tool_output", payload: { text: "", error: clip(String(state.error.message), 2000).text } })
      } else if (typeof state.output === "string" && state.output.trim()) {
        events.push({ kind: "tool_output", payload: clip(state.output, MAX_OUTPUT) })
      }
      return events
    }

    case "background_wait": {
      const jobs = (event.jobs ?? []) as { title?: string; kind?: string }[]
      if (!jobs.length) return []
      const seen = new Set<string>()
      const lines: string[] = []
      for (const job of jobs) {
        const line = `${job.kind ?? "job"}: ${job.title ?? ""}`
        if (seen.has(line)) continue
        seen.add(line)
        lines.push(line)
      }
      return [{ kind: "note", payload: { text: `waiting for ${lines.length} background job${lines.length === 1 ? "" : "s"}\n${lines.join("\n")}` } }]
    }

    case "retry": {
      const attempt = Number(event.attempt ?? 0)
      const message = (event.error as { message?: string } | undefined)?.message ?? "unknown error"
      return [{ kind: "note", payload: { text: `retrying (attempt ${attempt}): ${message}` } }]
    }

    case "error": {
      const message = (event.error as { message?: string } | undefined)?.message ?? "the run failed"
      return [{ kind: "error", payload: { message } }]
    }

    default:
      // `session.*` events and anything a future CLI adds: ignored on purpose
      // rather than stored raw, so the trace stays a vocabulary instead of a dump.
      return []
  }
}

/**
 * A sink adapter that takes CLI events and stores trace events.
 *
 * `createRenderer`'s `observe` receives the CLI's shape; the storage layer wants
 * the protocol's. This is the seam, kept separate so `toTrace` can be tested
 * without a database and a sink without the CLI.
 */
export function traceAdapter(write: (event: TraceEvent) => void): (event: Record<string, unknown>) => void {
  return (event) => {
    for (const converted of toTrace(event)) write(converted)
  }
}
