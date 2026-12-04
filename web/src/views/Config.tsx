/**
 * The configuration editor.
 *
 * A text area and not a form, and that is a considered choice: `opencode-actions.yml`
 * is a document the bot reads whole, with comments that explain each decision and
 * references that a form cannot preserve. A form that rewrites it would delete the
 * reasoning and turn a reviewed change into a diff nobody can read.
 *
 * What the page adds is everything around the text: which repository, what is
 * about to change, a diff, and how to undo it.
 */

import { useEffect, useMemo, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { listRepos, readConfig, saveConfig, listRevisions, readRevision, type ConfigFile } from "../client"
import { Button, absolute, when } from "../components/ui"

export function ConfigView() {
  const queryClient = useQueryClient()
  const { data: repoData, isLoading: loadingRepos } = useQuery({ queryKey: ["repos"], queryFn: listRepos })

  const configurable = (repoData?.repos ?? []).filter((repo) => repo.canConfigure)
  const [repository, setRepository] = useState<string>("")

  // Select the first writable repository once the list arrives, so the page is
  // usable without a click.
  useEffect(() => {
    if (!repository && configurable.length > 0) setRepository(configurable[0]!.fullName)
  }, [configurable, repository])

  if (loadingRepos) return <p className="text-sm text-ink-faint">loading repositories…</p>

  if (configurable.length === 0) {
    return (
      <div className="rounded-lg border border-line bg-surface-raised px-4 py-10 text-center">
        <p className="text-sm text-ink-dim">You have write access to no repository the bot is installed on.</p>
        <p className="mt-1 text-xs text-ink-faint">The editor can only change repositories you can push to.</p>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">Configuration</h1>
          <p className="text-xs text-ink-faint">
            The file the bot reads on every run. A save is a commit; the bot picks it up on its next request.
          </p>
        </div>
        <label className="flex items-center gap-2 text-xs text-ink-faint">
          repository
          <select
            value={repository}
            onChange={(event) => setRepository(event.target.value)}
            className="rounded-md border border-line bg-surface-raised px-2 py-1.5 font-mono text-xs text-ink"
          >
            {configurable.map((repo) => (
              <option key={repo.fullName} value={repo.fullName}>
                {repo.fullName}
              </option>
            ))}
          </select>
        </label>
      </header>

      {repository && <Editor key={repository} repository={repository} onSaved={() => queryClient.invalidateQueries({ queryKey: ["config", repository] })} />}
    </div>
  )
}

function Editor({ repository, onSaved }: { repository: string; onSaved: () => void }) {
  const queryClient = useQueryClient()
  const { data, isLoading, error } = useQuery({ queryKey: ["config", repository], queryFn: () => readConfig(repository) })

  const [draft, setDraft] = useState<string>("")
  const [message, setMessage] = useState("")
  const [branch, setBranch] = useState("")
  const [loaded, setLoaded] = useState<ConfigFile | null>(null)

  // Seed the draft from the server exactly once per load, so a refetch does not
  // overwrite what is being typed.
  useEffect(() => {
    if (data && !loaded) {
      setDraft(data.body)
      setLoaded(data)
    }
  }, [data, loaded])

  const save = useMutation({
    mutationFn: () =>
      saveConfig({
        repository,
        body: draft,
        ...(loaded?.sha ? { sha: loaded.sha } : {}),
        ...(message.trim() ? { message: message.trim() } : {}),
        ...(branch.trim() ? { branch: branch.trim() } : {}),
      }),
    onSuccess: (result) => {
      setMessage("")
      setLoaded((previous) => (previous ? { ...previous, body: draft, sha: result.sha } : previous))
      onSaved()
      queryClient.invalidateQueries({ queryKey: ["revisions", repository] })
    },
  })

  const changed = loaded ? draft !== loaded.body : draft.length > 0
  const diff = useMemo(() => (loaded ? lineDiff(loaded.body, draft) : []), [loaded, draft])

  if (isLoading) return <p className="text-sm text-ink-faint">loading…</p>
  if (error) return <p className="rounded-md border border-bad/30 bg-bad/5 px-3 py-2 text-sm text-bad">{(error as Error).message}</p>

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2 text-xs text-ink-faint">
        <span className="font-mono">{loaded?.path ?? "opencode-actions.yml"}</span>
        {loaded?.sha && <span className="font-mono opacity-60">@{loaded.sha.slice(0, 7)}</span>}
        <span className="ml-auto">{draft.split("\n").length} lines</span>
      </div>

      <textarea
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        spellCheck={false}
        className="h-[28rem] w-full resize-y rounded-lg border border-line bg-surface-sunken p-3 font-mono text-xs leading-relaxed text-ink outline-none focus:border-accent"
        aria-label="configuration content"
      />

      {changed && diff.length > 0 && (
        <details className="rounded-lg border border-line bg-surface-sunken">
          <summary className="cursor-pointer px-3 py-2 text-xs text-ink-dim">
            {diff.filter((line) => line.type !== "same").length} changed lines
          </summary>
          <pre className="max-h-64 overflow-auto border-t border-line/60 px-3 py-2 font-mono text-[11px] leading-relaxed">
            {diff.map((line, index) => (
              <div
                key={index}
                className={
                  line.type === "add" ? "text-ok" : line.type === "remove" ? "text-bad" : line.type === "skip" ? "text-ink-faint" : "text-ink-dim"
                }
              >
                {line.type === "add" ? "+ " : line.type === "remove" ? "- " : "  "}
                {line.text}
              </div>
            ))}
          </pre>
        </details>
      )}

      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-1 flex-col gap-1">
          <span className="text-[10px] uppercase tracking-wider text-ink-faint">commit message</span>
          <input
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            placeholder="config: update from the dashboard"
            className="rounded-md border border-line bg-surface-raised px-2 py-1.5 text-xs text-ink outline-none focus:border-accent"
          />
        </label>
        <label className="flex w-56 flex-col gap-1">
          <span className="text-[10px] uppercase tracking-wider text-ink-faint">branch (empty = default)</span>
          <input
            value={branch}
            onChange={(event) => setBranch(event.target.value)}
            placeholder="config/from-dashboard"
            className="rounded-md border border-line bg-surface-raised px-2 py-1.5 font-mono text-xs text-ink outline-none focus:border-accent"
          />
        </label>
        <Button variant="primary" onClick={() => save.mutate()} disabled={!changed} busy={save.isPending}>
          {changed ? "Save" : "No changes"}
        </Button>
        <Button onClick={() => setDraft(loaded?.body ?? "")} disabled={!changed}>
          Revert
        </Button>
      </div>

      {save.error && <p className="text-xs text-bad">{(save.error as Error).message}</p>}
      {save.isSuccess && <p className="text-xs text-ok">Saved — commit {save.data.sha.slice(0, 7)}.</p>}

      <Revisions repository={repository} onRestore={setDraft} />
    </div>
  )
}

/** Saves made from this page, so a mistake is undoable without git. */
function Revisions({ repository, onRestore }: { repository: string; onRestore: (body: string) => void }) {
  const { data } = useQuery({ queryKey: ["revisions", repository], queryFn: () => listRevisions(repository) })
  const [pending, setPending] = useState<number | null>(null)

  if (!data || data.revisions.length === 0) return null

  return (
    <details className="rounded-lg border border-line bg-surface-raised">
      <summary className="cursor-pointer px-3 py-2 text-xs text-ink-dim">{data.revisions.length} previous versions</summary>
      <ul className="divide-y divide-line/50 border-t border-line/60">
        {data.revisions.map((revision) => (
          <li key={revision.id} className="flex items-center gap-3 px-3 py-2 text-xs">
            <span className="font-mono text-ink-faint">{revision.commit_sha?.slice(0, 7) ?? "—"}</span>
            <span className="text-ink-dim">{revision.author ?? "unknown"}</span>
            <span className="text-ink-faint" title={absolute(revision.created_at)}>
              {when(revision.created_at)}
            </span>
            <span className="ml-auto font-mono text-ink-faint">{revision.size} bytes</span>
            <Button
              variant="ghost"
              busy={pending === revision.id}
              onClick={async () => {
                setPending(revision.id)
                try {
                  const { body } = await readRevision(revision.id)
                  onRestore(body)
                } finally {
                  setPending(null)
                }
              }}
            >
              load
            </Button>
          </li>
        ))}
      </ul>
    </details>
  )
}

/**
 * A line diff, without a library.
 *
 * Longest-common-subsequence over lines, which is enough for a configuration file
 * of a few hundred lines and avoids a dependency whose size would exceed the code
 * it replaces. Above a threshold it falls back to "these lines changed", because an
 * O(n²) table on two 3,000-line files is slower than a refresh.
 */
export function lineDiff(before: string, after: string): { type: "same" | "add" | "remove" | "skip"; text: string }[] {
  const a = before.split("\n")
  const b = after.split("\n")

  if (a.length * b.length > 4_000_000) {
    return [
      { type: "skip", text: `the file is too large to diff line by line (${a.length} → ${b.length} lines)` },
    ]
  }

  // Standard LCS table, then walk it back into a script.
  const table: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!)
    }
  }

  const out: { type: "same" | "add" | "remove"; text: string }[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ type: "same", text: a[i]! })
      i += 1
      j += 1
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      out.push({ type: "remove", text: a[i]! })
      i += 1
    } else {
      out.push({ type: "add", text: b[j]! })
      j += 1
    }
  }
  while (i < a.length) out.push({ type: "remove", text: a[i++]! })
  while (j < b.length) out.push({ type: "add", text: b[j++]! })

  // Collapse runs of unchanged lines so the changed parts stay close together.
  const collapsed: { type: "same" | "add" | "remove" | "skip"; text: string }[] = []
  let run = 0
  for (const line of out) {
    if (line.type === "same") {
      run += 1
      if (run <= 3) collapsed.push(line)
      else if (run === 4) collapsed.push({ type: "skip", text: "…" })
      continue
    }
    run = 0
    collapsed.push(line)
  }
  return collapsed
}
