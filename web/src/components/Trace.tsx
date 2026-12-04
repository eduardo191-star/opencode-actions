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
 *
 * Sizing note: this is the page read on a phone while a run is going. Body text is
 * 15px and monospace is 13px — the first version used 12px throughout and was
 * unreadable at arm's length.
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
  const [showAnswer, setShowAnswer] = useState(true)

  const visible = entries
    .filter((entry) => !(entry.kind === "reasoning" && !showReasoning))
    .map((entry) =>
      entry.kind === "tool" && !showOutput
        ? { ...entry, output: undefined, outputError: undefined, diff: undefined, diffTruncated: undefined }
        : entry,
    )

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-line bg-surface-raised px-3 py-2.5">
        <Toggle checked={showReasoning} onChange={setShowReasoning} label="Reasoning" />
        <Toggle checked={showOutput} onChange={setShowOutput} label="Tool output" />
        <Toggle checked={showAnswer} onChange={setShowAnswer} label="Answer" />
        <span className="ml-auto font-mono text-xs text-ink-faint">
          {entries.length} events · {entries.filter((entry) => entry.kind === "tool").length} tools
        </span>
      </div>

      {visible.length === 0 && !running && <p className="py-10 text-center text-sm text-ink-faint">This run recorded no events.</p>}

      <ol className="flex flex-col gap-0.5">
        {visible.map((entry) => (
          <Entry key={entry.key} entry={entry} />
        ))}
      </ol>

      {running && (
        <div className="flex items-center gap-2 py-3 text-sm text-live">
          <span className="h-1.5 w-1.5 rounded-full bg-live live-dot" aria-hidden="true" />
          waiting for the next events…
        </div>
      )}

      {answer && showAnswer && (
        <section className="mt-3 rounded-xl border border-accent/25 bg-accent-soft/40 p-4">
          <h3 className="mb-2 text-xs font-medium uppercase tracking-wide text-accent">Answer</h3>
          {/* Selectable and copyable, because the answer is usually what someone
              came to read. */}
          <div className="break-anywhere whitespace-pre-wrap text-[15px] leading-relaxed text-ink">{answer}</div>
        </section>
      )}
    </div>
  )
}

function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (value: boolean) => void; label: string }) {
  return (
    <label className="flex cursor-pointer select-none items-center gap-2 text-sm text-ink-dim">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="h-4 w-4 rounded border-line accent-[var(--color-accent)]"
      />
      {label}
    </label>
  )
}

function Entry({ entry }: { entry: TimelineEntry }) {
  switch (entry.kind) {
    case "step":
      return <StepLine entry={entry} />
    case "reasoning":
      return (
        <li className="flex gap-3 py-1.5">
          <span className="w-4 shrink-0 pt-1 text-center text-sm text-ink-faint" aria-hidden="true">
            💭
          </span>
          <p className="reasoning min-w-0 text-[15px]">{entry.text}</p>
        </li>
      )
    case "text":
      // Narration and the answer look the same in the trace; only the label
      // differs, and the answer is repeated at the bottom where it can be read
      // whole.
      return (
        <li className="flex gap-3 py-1.5">
          <span className="w-4 shrink-0" aria-hidden="true" />
          <p className={`break-anywhere whitespace-pre-wrap text-[15px] leading-relaxed ${entry.isAnswer ? "text-ink" : "text-ink-dim"}`}>
            {entry.text}
          </p>
        </li>
      )
    case "tool":
      return <ToolLine entry={entry} />
    case "note":
      return (
        <li className="flex gap-3 py-1.5">
          <span className="w-4 shrink-0 pt-0.5 text-center text-sm text-ink-faint" aria-hidden="true">
            ·
          </span>
          <p className="break-anywhere whitespace-pre-wrap text-sm text-ink-faint">{entry.text}</p>
        </li>
      )
    case "error":
      return (
        <li className="my-1.5 flex gap-3 rounded-lg border border-bad/30 bg-bad/10 px-3 py-2.5">
          <span className="w-4 shrink-0 text-center text-bad" aria-hidden="true">
            ✗
          </span>
          <p className="break-anywhere whitespace-pre-wrap text-sm text-bad">{entry.text}</p>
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
    <li className="mt-4 flex flex-wrap items-baseline gap-x-3 gap-y-1 border-t border-line pt-3 first:mt-0 first:border-0 first:pt-0">
      <span className="break-anywhere font-mono text-[13px] text-ink-dim">┌ {entry.agent ?? "agent"}</span>
      {entry.model && <span className="break-anywhere font-mono text-[13px] text-ink-faint">{entry.model}</span>}
      {parts.length > 0 && <span className="ml-auto font-mono text-xs text-ink-faint">{parts.join(" · ")}</span>}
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
  const hasOutput = Boolean(entry.output || entry.outputError || entry.diff)
  const [open, setOpen] = useState(failed)

  return (
    <li className="py-0.5">
      <button
        type="button"
        onClick={() => hasOutput && setOpen((value) => !value)}
        className={`flex w-full items-start gap-2.5 rounded-lg px-1.5 py-2 text-left transition-colors ${
          hasOutput ? "hover:bg-surface-raised" : "cursor-default"
        }`}
        aria-expanded={hasOutput ? open : undefined}
      >
        <span className={`w-4 shrink-0 pt-0.5 text-center text-sm ${failed ? "text-bad" : "text-accent"}`} aria-hidden="true">
          {view.icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-[15px] font-medium text-ink">{view.title}</span>
            {failed && <span className="text-xs font-medium uppercase tracking-wide text-bad">failed</span>}
          </span>
          {view.detail && <span className="break-anywhere mt-0.5 block font-mono text-[13px] text-ink-faint">{view.detail}</span>}
        </span>
        {hasOutput && (
          <span className="shrink-0 pt-1 font-mono text-xs text-ink-faint" aria-hidden="true">
            {open ? "▾" : "▸"}
          </span>
        )}
      </button>

      {open && (
        <div className="mb-2 ml-6 overflow-hidden rounded-lg border border-line bg-surface-sunken">
          {entry.outputError && (
            <pre className="tool-output border-b border-line px-3 py-2.5 font-mono text-[13px] text-bad">{entry.outputError}</pre>
          )}
          {entry.diff && <Diff text={entry.diff} truncated={entry.diffTruncated} />}
          {entry.output && <Output text={entry.output} />}
        </div>
      )}
    </li>
  )
}

/**
 * A diff, coloured line by line.
 *
 * This is what "the bot wrote something" actually means, and it is the block a
 * person opens. Colour is per line rather than a library: the additions are green,
 * the removals red, the hunk headers cyan, everything else dim — the same reading
 * a terminal gives, without a syntax highlighter in the bundle.
 */
function Diff({ text, truncated }: { text: string; truncated?: number }) {
  const [full, setFull] = useState(false)
  const lines = text.replace(/\n+$/, "").split("\n")
  const LIMIT = 60
  const cut = lines.length > LIMIT
  const shown = full || !cut ? lines : [...lines.slice(0, 30), `… ${lines.length - LIMIT} more lines …`, ...lines.slice(-29)]

  return (
    <div className="border-b border-line">
      <pre className="tool-output max-h-96 overflow-auto px-3 py-2.5 font-mono text-[13px] leading-relaxed">
        {shown.map((line, index) => {
          const tone =
            line.startsWith("+") && !line.startsWith("+++")
              ? "text-ok"
              : line.startsWith("-") && !line.startsWith("---")
                ? "text-bad"
                : line.startsWith("@@") || line.startsWith("***")
                  ? "text-live"
                  : "text-ink-dim"
          return (
            <div key={index} className={tone}>
              {line || " "}
            </div>
          )
        })}
      </pre>
      {(cut || truncated) && (
        <button
          type="button"
          onClick={() => setFull((value) => !value)}
          className="w-full border-t border-line px-3 py-2 text-left text-xs text-ink-faint transition-colors hover:text-ink"
        >
          {full ? "show less" : `show all ${lines.length}${truncated ? ` (+${truncated} chars cut)` : ""} lines`}
        </button>
      )}
    </div>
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
      <pre className="tool-output max-h-80 overflow-auto px-3 py-2.5 font-mono text-[13px] leading-relaxed text-ink-dim">{shown.join("\n")}</pre>
      {truncated && (
        <button
          type="button"
          onClick={() => setFull((value) => !value)}
          className="w-full border-t border-line px-3 py-2 text-left text-xs text-ink-faint transition-colors hover:text-ink"
        >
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
