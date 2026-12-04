/**
 * Where a run reports what it is doing.
 *
 * The bot has always written its log to stderr, which GitHub renders as text and
 * nothing can query. The dashboard needs the same information as structured
 * events it can filter, search and count. This module is the producer side of
 * `web/shared/protocol.ts`.
 *
 * Three properties matter more than completeness:
 *
 *   - **A dashboard being down is not a bot failure.** Every send is fire and
 *     forget with a short timeout, and a failure is a single line in the log.
 *   - **Batched.** One HTTP request per event would be 150 requests for one run;
 *     that is slow to send and expensive to store. Events accumulate and flush on
 *     size, on a timer, and at the end.
 *   - **Loss-bounded.** A run that is killed mid-way keeps every block it already
 *     sent, so a stall is diagnosable rather than an empty page.
 */

import { createHmac } from "node:crypto"
import type { RunTrigger, TaskMode, TraceEvent } from "./protocol.js"

export interface TraceMeta {
  trigger?: RunTrigger
  threadNumber?: number | null
  task?: TaskMode | null
  request?: string | null
  branch?: string | null
}

export interface TraceSinkOptions {
  /** Base URL of the dashboard, e.g. `https://bot.echosmart.me`. */
  url: string
  /** Shared with the Worker's `TRACE_SECRET`; signs each batch. */
  secret: string
  repository: string
  /** The key the UI subscribes to. Stable per run, so a page can be opened first. */
  traceKey: string
  /** Existing dashboard row id, if known. */
  runId?: number
  /** GitHub Actions run id (`GITHUB_RUN_ID`), for deep links and cancel. */
  githubRunId?: number
  /** Run metadata used when auto-creating the row on the first batch. */
  meta?: TraceMeta
  /** Starting sequence number (when multiple passes share one trace key). */
  startSeq?: number
  /** Flush after this many events. */
  batchSize?: number
  /** Or after this long, whichever comes first. */
  flushMs?: number
}

export interface TraceSink {
  /** Record one event. Never throws. */
  write(event: TraceEvent): void
  /**
   * Send what is buffered, then the outcome, and stop the timer.
   *
   * The outcome is in the batch rather than a separate call so a run that loses
   * its live socket — or never had one — is still marked finished. Without it the
   * row stays `running` forever, and a page polls a run that ended.
   */
  close(outcome?: {
    status: "succeeded" | "failed" | "cancelled"
    error?: string
    answer?: string
    durationMs?: number
  }): Promise<void>
  /** How many events were stored, for the run summary line. */
  stored(): number
}

/**
 * A sink that discards everything.
 *
 * The default when no dashboard is configured. Returning this rather than null
 * keeps every call site free of `?.` — the runner writes to a sink unconditionally.
 */
export function nullSink(): TraceSink {
  return { write: () => {}, close: async () => {}, stored: () => 0 }
}

/**
 * A signed, batched sink.
 *
 * The signature covers the body and the timestamp, so a captured request cannot
 * be replayed later with different events: the Worker rejects a timestamp more
 * than five minutes old.
 */
export function createTraceSink(options: TraceSinkOptions): TraceSink {
  // 15 events * 5 columns = 75 bound parameters, safely under Cloudflare D1's
  // 100-parameter limit per prepared statement.
  const batchSize = options.batchSize ?? 15
  const flushMs = options.flushMs ?? 2000
  const base = options.url.replace(/\/+$/, "")

  let buffer: TraceEvent[] = []
  let sent = 0
  let seq = options.startSeq ?? 0
  let timer: NodeJS.Timeout | null = null
  let closing = false

  const signature = (body: string, timestamp: string) =>
    createHmac("sha256", options.secret).update(`${timestamp}.${body}`).digest("hex")

  let final: { status: string; error?: string; answer?: string; durationMs?: number } | null = null

  const flush = async () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (!buffer.length && !final) return

    const events = buffer
    const outcome = final
    buffer = []
    final = null

    const body = JSON.stringify({
      repository: options.repository,
      traceKey: options.traceKey,
      ...(options.runId ? { runId: options.runId } : {}),
      ...(options.githubRunId ? { githubRunId: options.githubRunId } : {}),
      ...(options.meta ? { meta: options.meta } : {}),
      events: events.map((event) => ({ ...event, seq: seq++ })),
      ...(outcome ? { outcome } : {}),
    })
    const timestamp = String(Date.now())

    try {
      const response = await fetch(`${base}/api/trace`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-trace-signature": signature(body, timestamp), "x-trace-timestamp": timestamp },
        body,
        // Short: the run must not wait on a dashboard. A slow ingest is worth
        // less than a minute of wall clock inside a six-hour job.
        signal: AbortSignal.timeout(5000),
      })
      if (response.ok) sent += events.length
      // A rejected batch is not retried. The alternative is a queue that grows
      // through a run that is already failing, and the log line below says so.
      else if (!closing) process.stderr.write(`[trace] dashboard answered ${response.status}; ${events.length} events dropped\n`)
    } catch (error) {
      if (!closing) process.stderr.write(`[trace] dashboard unreachable: ${(error as Error).message}\n`)
    }
  }

  const schedule = () => {
    if (timer) return
    timer = setTimeout(() => {
      void flush()
    }, flushMs)
    // Do not hold the process open for a timer that only sends telemetry.
    timer.unref?.()
  }

  return {
    write(event: TraceEvent) {
      buffer.push(event)
      if (buffer.length >= batchSize) void flush()
      else schedule()
    },
    async close(outcome) {
      closing = true
      if (outcome) final = outcome
      await flush()
    },
    stored: () => sent,
  }
}
