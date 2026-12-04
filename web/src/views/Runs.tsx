/**
 * The list of runs, filtered by repository.
 *
 * The repository is part of the route (`/r/:owner/:name`) rather than a filter in
 * memory, for two reasons: a bookmarked link reopens the same view, and the API
 * can scope the query instead of returning every run the account has ever made.
 *
 * **One row, two shapes.** A table is right on a desktop and wrong on a phone:
 * eight columns at 360px is a horizontal scroll nobody discovers. Below `sm` each
 * run is a card, which is the same data arranged to be read rather than scanned.
 */

import { useQuery } from "@tanstack/react-query"
import { Link, useParams } from "react-router-dom"
import * as api from "../client"
import { Card, Empty, PageHeader, Status, Trigger, absolute, when } from "../components/ui"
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
    <div className="flex flex-col gap-5">
      <PageHeader
        title={repository ?? "All runs"}
        subtitle={
          isLoading ? "loading…" : data ? `${data.runs.length} run${data.runs.length === 1 ? "" : "s"}` : undefined
        }
      />

      {error && (
        <p className="rounded-lg border border-bad/30 bg-bad/10 px-3.5 py-2.5 text-sm text-bad">{(error as Error).message}</p>
      )}

      {data && data.runs.length === 0 && (
        <Empty
          title="No runs recorded yet"
          hint="A run appears here when the bot starts one from an issue, a comment, or the Launch page."
        />
      )}

      {data && data.runs.length > 0 && <RunList runs={data.runs} />}
    </div>
  )
}

type Run = Awaited<ReturnType<typeof api.listRuns>>["runs"][number]

function RunList({ runs }: { runs: Run[] }) {
  return (
    <>
      {/* Phone: one card per run, the link covers the whole card. */}
      <ul className="flex flex-col gap-2.5 sm:hidden">
        {runs.map((run) => (
          <li key={run.id}>
            <Link
              to={runPath(run.id)}
              className="flex flex-col gap-2 rounded-xl border border-line bg-surface-raised p-3.5 transition-colors active:bg-surface-sunken"
            >
              <div className="flex items-start justify-between gap-2">
                <span className="break-anywhere min-w-0 flex-1 font-mono text-[13px] text-ink">{run.repository}</span>
                <Status status={run.status} size="small" />
              </div>

              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-faint">
                {run.task && <span className="font-mono">{run.task}</span>}
                <span>{duration(run.durationMs)}</span>
                <span>{cost(run.costUsd)}</span>
                <span title={absolute(run.startedAt)} className="ml-auto">
                  {when(run.startedAt)}
                </span>
              </div>

              {run.request && <p className="line-clamp-2 text-sm text-ink-dim">{run.request}</p>}
            </Link>
          </li>
        ))}
      </ul>

      {/* Desktop: the table. `overflow-x-auto` is the fallback between 640px and
          the point where every column fits, rather than clipping them. */}
      <Card className="hidden overflow-hidden sm:block">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="border-b border-line text-xs font-medium uppercase tracking-wide text-ink-faint">
                <th className="px-3 py-2.5">Status</th>
                <th className="px-3 py-2.5">Repository</th>
                <th className="px-3 py-2.5">Task</th>
                <th className="hidden px-3 py-2.5 md:table-cell">Trigger</th>
                <th className="hidden px-3 py-2.5 lg:table-cell">Model</th>
                <th className="hidden px-3 py-2.5 text-right lg:table-cell">Tokens</th>
                <th className="hidden px-3 py-2.5 text-right lg:table-cell">Cost</th>
                <th className="px-3 py-2.5 text-right">When</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <tr key={run.id} className="border-b border-line-soft transition-colors last:border-0 hover:bg-surface-sunken">
                  <td className="px-3 py-2.5">
                    <Status status={run.status} size="small" />
                  </td>
                  <td className="px-3 py-2.5">
                    <Link to={runPath(run.id)} className="text-sm text-ink hover:text-accent">
                      {run.repository}
                      {run.threadNumber && <span className="ml-1.5 text-ink-faint">#{run.threadNumber}</span>}
                    </Link>
                  </td>
                  <td className="px-3 py-2.5 font-mono text-[13px] text-ink-dim">{run.task ?? "—"}</td>
                  <td className="hidden px-3 py-2.5 md:table-cell">
                    <Trigger trigger={run.trigger} />
                  </td>
                  <td className="hidden max-w-64 truncate px-3 py-2.5 font-mono text-[13px] text-ink-faint lg:table-cell">
                    {run.model ?? "—"}
                  </td>
                  <td className="hidden px-3 py-2.5 text-right font-mono text-[13px] text-ink-faint lg:table-cell">
                    {(() => {
                      const total = (run.tokens.input ?? 0) + (run.tokens.output ?? 0) + (run.tokens.reasoning ?? 0)
                      return total > 0 ? compact(total) : "—"
                    })()}
                  </td>
                  <td className="hidden px-3 py-2.5 text-right font-mono text-[13px] text-ink-faint lg:table-cell">
                    {cost(run.costUsd)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5 text-right text-sm text-ink-faint" title={absolute(run.startedAt)}>
                    {when(run.startedAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </>
  )
}

/** The per-repository totals: what the dashboard opens on. */
export function OverviewView() {
  const { data, isLoading } = useQuery({ queryKey: ["stats"], queryFn: api.allStats, refetchInterval: 15_000 })

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Overview" subtitle="Totals per repository, for every run this dashboard recorded." />

      {isLoading && <p className="text-sm text-ink-faint">loading…</p>}

      {data && data.stats.length === 0 && (
        <Empty title="Nothing recorded yet" hint="Launch a run to start collecting traces, tokens and cost." />
      )}

      {data && data.stats.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {data.stats.map((row) => (
            <Link
              key={row.repository}
              to={`/r/${row.repository}`}
              className="flex flex-col gap-3 rounded-xl border border-line bg-surface-raised p-4 transition-colors hover:border-ink-faint"
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="break-anywhere min-w-0 font-mono text-[13px] font-medium">{row.repository}</span>
                <span className="shrink-0 text-sm text-ink-faint">{row.runs}</span>
              </div>

              <div className="flex items-center gap-3 text-sm">
                {Number(row.failed) > 0 && <span className="text-bad">{row.failed} failed</span>}
                <span className="text-ok">{row.succeeded} ok</span>
                <span className="ml-auto font-mono text-[13px] text-ink-faint">{cost(Number(row.cost))}</span>
              </div>

              <div className="flex items-center justify-between border-t border-line-soft pt-2.5 font-mono text-xs text-ink-faint">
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
    <section className="flex flex-col gap-2.5">
      <h2 className="text-sm font-medium uppercase tracking-wide text-ink-faint">Recent</h2>
      <Card className="divide-y divide-line-soft">
        {data.runs.map((run) => (
          <Link key={run.id} to={runPath(run.id)} className="flex items-center gap-3 px-3.5 py-3 transition-colors hover:bg-surface-sunken">
            <Status status={run.status} size="small" />
            <span className="break-anywhere min-w-0 flex-1 truncate text-sm">{run.repository}</span>
            <span className="hidden shrink-0 font-mono text-[13px] text-ink-faint sm:inline">{run.task ?? ""}</span>
            <span className="hidden shrink-0 font-mono text-xs text-ink-faint sm:inline">{duration(run.durationMs)}</span>
            <span className="shrink-0 text-sm text-ink-faint">{when(run.startedAt)}</span>
          </Link>
        ))}
      </Card>
    </section>
  )
}
