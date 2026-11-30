/**
 * The list of runs, filtered by repository.
 *
 * The repository is part of the route (`/r/:owner/:name`) rather than a filter in
 * memory, for two reasons: a bookmarked link reopens the same view, and the API
 * can scope the query instead of returning every run the account has ever made.
 */

import { useQuery } from "@tanstack/react-query"
import { Link, useParams } from "react-router-dom"
import * as api from "../client"
import { Status, Trigger, when, absolute } from "../components/ui"
import { compact, cost, duration } from "../timeline"
import { runPath } from "../routes"

export function RunsView() {
  const { owner, name } = useParams<{ owner?: string; name?: string }>()
  const repository = owner && name ? `${owner}/${name}` : undefined

  const { data, isLoading, error } = useQuery({
    queryKey: ["runs", repository ?? "all"],
    queryFn: () => api.listRuns(repository),
    // A run that is going is the reason to keep this page open; a run that ended
    // is not going to change. Five seconds is slow enough to stay under the
    // Workers request budget and fast enough to watch a step land.
    refetchInterval: 5000,
  })

  return (
    <div className="flex flex-col gap-4">
      <header className="flex items-baseline justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">{repository ?? "All runs"}</h1>
          <p className="text-xs text-ink-faint">
            {isLoading
              ? "loading…"
              : data
                ? `${data.runs.length} run${data.runs.length === 1 ? "" : "s"}`
                : ""}
          </p>
        </div>
      </header>

      {error && <p className="rounded-md border border-bad/30 bg-bad/5 px-3 py-2 text-sm text-bad">{(error as Error).message}</p>}

      {data && data.runs.length === 0 && (
        <div className="rounded-lg border border-line bg-surface-raised px-4 py-10 text-center">
          <p className="text-sm text-ink-dim">No runs recorded yet.</p>
          <p className="mt-1 text-xs text-ink-faint">
            A run appears here when the bot starts one from an issue, a comment, or the Launch page.
          </p>
        </div>
      )}

      {data && data.runs.length > 0 && (
        <div className="overflow-hidden rounded-lg border border-line">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="border-b border-line bg-surface-raised text-[10px] uppercase tracking-wider text-ink-faint">
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="px-3 py-2 font-medium">Repository</th>
                <th className="hidden px-3 py-2 font-medium md:table-cell">Task</th>
                <th className="hidden px-3 py-2 font-medium md:table-cell">Trigger</th>
                <th className="hidden px-3 py-2 font-medium lg:table-cell">Model</th>
                <th className="hidden px-3 py-2 text-right font-medium lg:table-cell">Tokens</th>
                <th className="hidden px-3 py-2 text-right font-medium lg:table-cell">Cost</th>
                <th className="px-3 py-2 text-right font-medium">When</th>
              </tr>
            </thead>
            <tbody>
              {data.runs.map((run) => (
                <tr key={run.id} className="border-b border-line/50 last:border-0 hover:bg-surface-raised">
                  <td className="px-3 py-2">
                    <Status status={run.status} />
                  </td>
                  <td className="px-3 py-2">
                    <Link to={runPath(run.id)} className="text-sm text-ink hover:text-accent">
                      {run.repository}
                    </Link>
                    {run.threadNumber && <span className="ml-1.5 text-xs text-ink-faint">#{run.threadNumber}</span>}
                  </td>
                  <td className="hidden px-3 py-2 font-mono text-xs text-ink-dim md:table-cell">{run.task ?? "—"}</td>
                  <td className="hidden px-3 py-2 md:table-cell">
                    <Trigger trigger={run.trigger} />
                  </td>
                  <td className="hidden max-w-[16rem] truncate px-3 py-2 font-mono text-xs text-ink-faint lg:table-cell">{run.model ?? "—"}</td>
                  <td className="hidden px-3 py-2 text-right font-mono text-xs text-ink-faint lg:table-cell">
                    {run.tokens.input ? compact((run.tokens.input ?? 0) + (run.tokens.output ?? 0)) : "—"}
                  </td>
                  <td className="hidden px-3 py-2 text-right font-mono text-xs text-ink-faint lg:table-cell">{cost(run.costUsd)}</td>
                  <td className="px-3 py-2 text-right text-xs text-ink-faint" title={absolute(run.startedAt)}>
                    {when(run.startedAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

/** The per-repository totals: what the dashboard opens on. */
export function OverviewView() {
  const { data, isLoading } = useQuery({ queryKey: ["stats"], queryFn: api.allStats, refetchInterval: 15_000 })

  return (
    <div className="flex flex-col gap-4">
      <header>
        <h1 className="text-lg font-semibold">Overview</h1>
        <p className="text-xs text-ink-faint">Totals per repository, for every run this dashboard recorded.</p>
      </header>

      {isLoading && <p className="text-sm text-ink-faint">loading…</p>}

      {data && data.stats.length === 0 && (
        <div className="rounded-lg border border-line bg-surface-raised px-4 py-10 text-center text-sm text-ink-dim">
          Nothing recorded yet. Launch a run to start collecting.
        </div>
      )}

      {data && data.stats.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {data.stats.map((row) => (
            <Link
              key={row.repository}
              to={`/r/${row.repository}`}
              className="flex flex-col gap-2 rounded-lg border border-line bg-surface-raised p-4 transition-colors hover:border-ink-faint"
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="truncate text-sm font-medium">{row.repository}</span>
                <span className="shrink-0 text-xs text-ink-faint">{row.runs} runs</span>
              </div>
              <div className="flex items-center gap-3 text-xs">
                {Number(row.failed) > 0 && <span className="text-bad">{row.failed} failed</span>}
                <span className="text-ok">{row.succeeded} ok</span>
                <span className="ml-auto font-mono text-ink-faint">{cost(Number(row.cost))}</span>
              </div>
              <div className="flex items-center justify-between font-mono text-[11px] text-ink-faint">
                <span>{compact(Number(row.tokens))} tokens</span>
                <span>{when(row.last_run)}</span>
              </div>
            </Link>
          ))}
        </div>
      )}

      <RecentRuns />
    </div>
  )
}

function RecentRuns() {
  const { data } = useQuery({ queryKey: ["runs", "all"], queryFn: () => api.listRuns(undefined, 10), refetchInterval: 5000 })
  if (!data || data.runs.length === 0) return null

  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-xs uppercase tracking-wider text-ink-faint">Recent</h2>
      <ul className="flex flex-col divide-y divide-line/50 overflow-hidden rounded-lg border border-line">
        {data.runs.map((run) => (
          <li key={run.id}>
            <Link to={runPath(run.id)} className="flex items-center gap-3 px-3 py-2 hover:bg-surface-raised">
              <Status status={run.status} />
              <span className="truncate text-sm">{run.repository}</span>
              <span className="font-mono text-xs text-ink-faint">{run.task ?? ""}</span>
              <span className="ml-auto shrink-0 font-mono text-xs text-ink-faint">{duration(run.durationMs)}</span>
              <span className="shrink-0 text-xs text-ink-faint">{when(run.startedAt)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  )
}
