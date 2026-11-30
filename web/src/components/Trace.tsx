/**
 * One run, as it happened.
 *
 * The layout follows the terminal renderer deliberately: a reader who has looked
 * at a GitHub Actions log should recognise this page. What changes is that every
 * part is foldable, searchable and clickable, which a log is not.
 *
 * Order matters and is preserved: the trace is a sequence, and a tool call shown
 * after the answer that cites it is a lie about how the run went.
 */

import { useMemo, useState } from "react"
import type { StoredTraceEvent, TokenCounts } from "@shared/protocol"
import { answerOf, buildTimeline, compact, cost, describeTool, duration, type TimelineEntry } from "../timeline"

export function Trace({ events, running }: { events: StoredTraceEvent[]; running: boolean }) {
  const entries = useMemo(() => buildTimeline(events), [events])
  const answer = useMemo(() => answerOf(entries), [entries])

  // Filtering is by kind rather than by text: "show me only the tools" is the
  // question a person has when a run goes wrong; full-text search over 16 KB
  // output blocks is a different tool.
  const [showReasoning, setShowReasoning] = useState(true)
  const [showOutput, setShowOutput] = useState(true)

  const visible = entries.filter((entry) => {
    if (entry.kind === "reasoning" && !showReasoning) return false
    if (entry.kind === "tool" && !showOutput) return { ...entry, output: undefined } as TimelineEntry
    return true
  })

  return (
    <div className="flex flex-col gap-1">
      <div className="mb-2 flex flex-wrap items-center gap-3 text-xs text-ink-faint">
        <label className="flex cursor-pointer select-none items-center gap-1.5">
          <input type="checkbox" checked={showReasoning} onChange={(event) => setShowReasoning(event.target.checked)} className="accent-[var(--color-accent)]" />
          reasoning
        </label>
        <label className="flex cursor-pointer select-none items-center gap-1.5">
          <input type="checkbox" checked={showOutput} onChange={(event) => setShowOutput(event.target.checked)} className="accent-[var(--color-accent)]" />
          tool output
        </label>
        <span className="ml-auto font-mono">
          {entries.length} events · {entries.filter((entry) => entry.kind === "tool").length} tools
        </span>
      </div>

      {visible.length === 0 && !running && <p className="py-8 text-center text-sm text-ink-faint">This run recorded no events.</p>}

      <ol className="flex flex-col">
        {visible.map((entry) => (
          <Entry key={entry.key} entry={entry} />
        ))}
      </ol>

      {running && (
        <div className="flex items-center gap-2 py-3 text-xs text-live">
          <span className="h-1.5 w-1.5 rounded-full bg-live live-dot" aria-hidden="true" />
          waiting for the next events…
        </div>
      )}

      {answer && (
        <section className="mt-4 rounded-lg border border-line bg-surface-raised p-4">
          <h3 className="mb-2 text-[10px] uppercase tracking-wider text-ink-faint">Answer</h3>
          {/* Selectable and copyable, because the answer is usually what someone
              came to read. */}
          <div className="whitespace-pre-wrap text-sm leading-relaxed text-ink">{answer}</div>
        </section>
      )}
    </div>
  )
}

function Entry({ entry }: { entry: TimelineEntry }) {
  switch (entry.kind) {
    case "step":
      return <StepLine entry={entry} />
    case "reasoning":
      return (
        <li className="flex gap-3 py-1">
          <span className="w-4 shrink-0 text-center text-xs text-ink-faint" aria-hidden="true">
            💭
          </span>
          <p className="reasoning text-sm">{entry.text}</p>
        </li>
      )
    case "text":
      // Narration and the answer look the same in the trace; only the label
      // differs, and the answer is repeated at the bottom where it can be read
      // whole.
      return (
        <li className="flex gap-3 py-1">
          <span className="w-4 shrink-0" aria-hidden="true" />
          <p className={`whitespace-pre-wrap text-sm leading-relaxed ${entry.isAnswer ? "text-ink" : "text-ink-dim"}`}>{entry.text}</p>
        </li>
      )
    case "tool":
      return <ToolLine entry={entry} />
    case "note":
      return (
        <li className="flex gap-3 py-1">
          <span className="w-4 shrink-0 text-center text-xs text-ink-faint" aria-hidden="true">
            ·
          </span>
          <p className="whitespace-pre-wrap text-xs text-ink-faint">{entry.text}</p>
        </li>
      )
    case "error":
      return (
        <li className="my-1 flex gap-3 rounded-md border border-bad/30 bg-bad/5 px-3 py-2">
          <span className="w-4 shrink-0 text-center text-xs text-bad" aria-hidden="true">
            ✗
          </span>
          <p className="whitespace-pre-wrap text-sm text-bad">{entry.text}</p>
        </li>
      )
  }
}

/** A step boundary: which agent and model, and what it cost. */
function StepLine({ entry }: { entry: TimelineEntry }) {
  const tokens = entry.tokens ?? {}
  const parts = [
    tokens.input ? `${compact(tokens.input)} in` : null,
    tokens.output ? `${compact(tokens.output)} out` : null,
    tokens.reasoning ? `${compact(tokens.reasoning)} reasoning` : null,
    tokens.cacheRead ? `${compact(tokens.cacheRead)} cached` : null,
    entry.cost !== undefined ? cost(entry.cost) : null,
    entry.reason,
  ].filter(Boolean)

  return (
    <li className="mt-3 flex flex-wrap items-baseline gap-x-3 gap-y-1 border-t border-line/60 pt-2 first:mt-0 first:border-0">
      <span className="font-mono text-xs text-ink-dim">┌ {entry.agent ?? "agent"}</span>
      {entry.model && <span className="font-mono text-xs text-ink-faint">{entry.model}</span>}
      {parts.length > 0 && <span className="ml-auto font-mono text-[11px] text-ink-faint">{parts.join(" · ")}</span>}
    </li>
  )
}

/**
 * A tool call, its argument on the same line, and its output folded underneath.
 *
 * Folded by default: a run with thirty tools is unreadable if every `git status`
 * is expanded, and the line that matters is usually the one that failed. A failed
 * tool opens itself, because that is the one a reader came for.
 */
function ToolLine({ entry }: { entry: TimelineEntry }) {
  const tool = entry.tool
  if (!tool) return null
  const view = describeTool(tool.name, tool.input)
  const failed = tool.status === "error"
  const hasOutput = Boolean(entry.output || entry.outputError)
  const [open, setOpen] = useState(failed)

  return (
    <li className="py-0.5">
      <button
        type="button"
        onClick={() => hasOutput && setOpen((value) => !value)}
        className={`flex w-full items-baseline gap-2 rounded px-1 py-1 text-left ${hasOutput ? "hover:bg-surface-raised" : "cursor-default"}`}
        aria-expanded={hasOutput ? open : undefined}
      >
        <span className={`w-4 shrink-0 text-center text-xs ${failed ? "text-bad" : "text-accent"}`} aria-hidden="true">
          {view.icon}
        </span>
        <span className="text-sm font-medium text-ink">{view.title}</span>
        {view.detail && <span className="truncate font-mono text-xs text-ink-faint">{view.detail}</span>}
        {failed && <span className="ml-auto text-[10px] uppercase tracking-wider text-bad">failed</span>}
        {hasOutput && !failed && (
          <span className="ml-auto font-mono text-[10px] text-ink-faint" aria-hidden="true">
            {open ? "▾" : "▸"}
          </span>
        )}
      </button>

      {open && (
        <div className="ml-6 mt-1 rounded-md border border-line/60 bg-surface-sunken">
          {entry.outputError && (
            <pre className="tool-output border-b border-line/60 px-3 py-2 font-mono text-xs text-bad">{entry.outputError}</pre>
          )}
          {entry.output && <Output text={entry.output} />}
        </div>
      )}
    </li>
  )
}

/** Output, cut in the middle: the start explains it and the end is the result. */
function Output({ text }: { text: string }) {
  const [full, setFull] = useState(false)
  const lines = text.split("\n")
  const LIMIT = 40
  const truncated = lines.length > LIMIT

  const shown = full || !truncated ? lines : [...lines.slice(0, 20), `… ${lines.length - LIMIT} of ${lines.length} lines hidden …`, ...lines.slice(-19)]

  return (
    <div>
      <pre className="tool-output max-h-[28rem] overflow-auto px-3 py-2 font-mono text-xs text-ink-dim">{shown.join("\n")}</pre>
      {truncated && (
        <button type="button" onClick={() => setFull((value) => !value)} className="w-full border-t border-line/60 px-3 py-1 text-left text-[11px] text-ink-faint hover:text-ink">
          {full ? "show less" : `show all ${lines.length} lines`}
        </button>
      )}
    </div>
  )
}

/** The numbers for a finished run, in the place a person looks for them. */
export function RunMetrics({ run }: { run: { durationMs: number | null; costUsd: number | null; tokens: TokenCounts | Record<string, number | undefined> } }) {
  const tokens = run.tokens ?? {}
  const total = (tokens.input ?? 0) + (tokens.output ?? 0) + (tokens.reasoning ?? 0)
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs text-ink-faint">
      <span>{duration(run.durationMs)}</span>
      <span>{cost(run.costUsd)}</span>
      {total > 0 && <span>{compact(total)} tokens</span>}
      {tokens.cacheRead ? <span>{compact(tokens.cacheRead)} cached</span> : null}
    </div>
  )
}
