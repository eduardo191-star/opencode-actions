/**
 * One run, in full.
 *
 * Two sources, in a deliberate order. The live room carries events as they
 * happen; the query is the fallback and the initial load. When the room is
 * connected the poll is switched off — two sources disagreeing about the same
 * trace is worse than a second of delay.
 */

import { useEffect, useMemo, useRef, useState } from "react"
import { useMutation, useQuery } from "@tanstack/react-query"
import { Link, useParams } from "react-router-dom"
import type { StoredTraceEvent } from "@shared/protocol"
import { cancelRun, runDetail } from "../client"
import { Button, Metric, Status, Trigger, absolute, when } from "../components/ui"
import { RunMetrics, Trace } from "../components/Trace"
import { useRoom, type LiveFrame } from "../useRoom"

export function RunView() {
  const { id } = useParams<{ id: string }>()
  const runId = Number(id)
  const validId = Number.isInteger(runId) && runId > 0

  const { data, error, isLoading, refetch } = useQuery({
    queryKey: ["run", runId],
    queryFn: () => runDetail(runId),
    enabled: validId,
    refetchInterval: (query) => (query.state.data?.run.status === "running" || query.state.data?.run.status === "queued" ? 3000 : false),
  })

  const cancel = useMutation({
    mutationFn: () => cancelRun(runId),
    onSuccess: () => void refetch(),
  })

  // Events that arrived over the socket, on top of what the query returned. Keyed
  // by `seq` so a reconnect that replays history does not duplicate the page.
  const [live, setLive] = useState<StoredTraceEvent[]>([])
  const seen = useRef(new Set<number>())

  useEffect(() => {
    // A different run means a different set of ids.
    setLive([])
    seen.current = new Set()
  }, [runId])

  const running = data?.run.status === "running" || data?.run.status === "queued"
  const traceKey = running ? data?.run.traceKey ?? undefined : undefined

  const room = useRoom(traceKey, (frame: LiveFrame) => {
    if (frame.t === "event" && frame.e) {
      const seq = frame.seq ?? 0
      if (seen.current.has(seq)) return
      seen.current.add(seq)
      setLive((previous) => [...previous, { ...frame.e!, seq, at: new Date().toISOString() } as StoredTraceEvent].sort((a, b) => a.seq - b.seq))
    }
    if (frame.t === "status" && (frame.status === "succeeded" || frame.status === "failed" || frame.status === "cancelled")) {
      // The run ended: ask the server for the recorded row so the header matches
      // the trace.
      void refetch()
    }
  })

  const trace = useMemo(() => {
    const bySeq = new Map<number, StoredTraceEvent>()
    for (const event of data?.trace ?? []) bySeq.set(event.seq, event)
    for (const event of live) bySeq.set(event.seq, event)
    return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
  }, [data?.trace, live])

  if (!validId) return <p className="rounded-md border border-bad/30 bg-bad/5 px-3 py-2 text-sm text-bad">Invalid run id.</p>
  if (isLoading) return <p className="text-sm text-ink-faint">loading…</p>
  if (error) return <p className="rounded-md border border-bad/30 bg-bad/5 px-3 py-2 text-sm text-bad">{(error as Error).message}</p>
  if (!data) return null

  const { run } = data
  const isLive = run.status === "running" || run.status === "queued"

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline gap-3">
          <Link to={`/r/${run.repository}`} className="text-sm text-ink-dim hover:text-accent">
            {run.repository}
          </Link>
          {run.threadNumber && (
            <a
              href={`https://github.com/${run.repository}/${run.trigger === "pull_request" ? "pull" : "issues"}/${run.threadNumber}`}
              target="_blank"
              rel="noreferrer"
              className="font-mono text-sm text-accent hover:underline"
            >
              #{run.threadNumber} ↗
            </a>
          )}
          <Status status={run.status} />
          {isLive && (
            <span className="flex items-center gap-1.5 text-xs text-ink-faint">
              <span className={`h-1.5 w-1.5 rounded-full ${room.connected ? "bg-live live-dot" : "bg-warn"}`} aria-hidden="true" />
              {room.connected ? "live" : "reconnecting"}
              {room.viewers > 1 && <span className="ml-1">· {room.viewers} watching</span>}
            </span>
          )}
          {isLive && (
            <Button
              variant="danger"
              busy={cancel.isPending}
              onClick={() => cancel.mutate()}
              className="ml-auto px-2.5 py-1 text-xs"
            >
              Cancel
            </Button>
          )}
        </div>

        {run.request && <p className="max-w-3xl whitespace-pre-wrap text-sm text-ink-dim">{run.request}</p>}

        <div className="flex flex-wrap gap-x-8 gap-y-3 rounded-lg border border-line bg-surface-raised px-4 py-3">
          <Metric label="Task" value={run.task ?? "—"} mono />
          <Metric label="Agent" value={run.agent ?? "—"} mono />
          <Metric label="Model" value={run.model ?? "—"} mono />
          {run.reasoning && <Metric label="Reasoning" value={run.reasoning} mono />}
          {run.branch && <Metric label="Branch" value={run.branch} mono />}
          <Metric label="Trigger" value={<Trigger trigger={run.trigger} />} />
          <Metric label="Started" value={<span title={absolute(run.startedAt)}>{when(run.startedAt)}</span>} />
          <div className="ml-auto self-end">
            <RunMetrics run={run} />
          </div>
        </div>

        {run.error && <p className="rounded-md border border-bad/30 bg-bad/5 px-3 py-2 font-mono text-xs text-bad">{run.error}</p>}
      </header>

      <section>
        <h2 className="mb-2 text-xs uppercase tracking-wider text-ink-faint">Trace</h2>
        <Trace events={trace} running={isLive} />
      </section>
    </div>
  )
}
