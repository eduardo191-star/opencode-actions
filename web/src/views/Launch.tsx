/**
 * Launch a run.
 *
 * Every field here maps to something the CLI already accepts, so the button and a
 * comment on an issue are the same request in two shapes. The model and reasoning
 * overrides are sent as text appended to the request, exactly as a comment would
 * carry `--model … --reasoning …`: one parser, not two.
 */

import { useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "react-router-dom"
import { listRepos, startRun } from "../client"
import { Button } from "../components/ui"
import { runPath } from "../routes"

/** The tasks, with what each one is for. The list mirrors the bot's `TASK_MODES`. */
const TASKS = [
  { id: "implement", label: "Implement", hint: "Do the work on a branch and open a pull request." },
  { id: "review", label: "Review", hint: "Read a pull request and comment inline; never writes." },
  { id: "fix", label: "Fix", hint: "Change the code and push to the branch under review." },
  { id: "test", label: "Test", hint: "Write or run tests for the change." },
  { id: "docs", label: "Docs", hint: "Update documentation for the change." },
  { id: "triage", label: "Triage", hint: "Classify an issue and outline a plan." },
  { id: "answer", label: "Answer", hint: "Answer a question with repository evidence." },
  { id: "describe", label: "Describe", hint: "Rewrite a pull request description from its diff." },
] as const

/** Levels the free-pi provider maps to model variants. */
const REASONING = ["none", "minimal", "low", "medium", "high", "max"] as const

export function LaunchView() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { data: repoData, isLoading } = useQuery({ queryKey: ["repos"], queryFn: listRepos })

  const configurable = (repoData?.repos ?? []).filter((repo) => repo.canConfigure)

  const [repository, setRepository] = useState("")
  const [task, setTask] = useState<string>("implement")
  const [threadNumber, setThreadNumber] = useState("")
  const [request, setRequest] = useState("")
  const [model, setModel] = useState("")
  const [reasoning, setReasoning] = useState("")

  const launch = useMutation({
    mutationFn: () =>
      startRun({
        repository: repository || configurable[0]?.fullName || "",
        task,
        ...(threadNumber.trim() ? { threadNumber: Number(threadNumber) } : {}),
        ...(request.trim() ? { request: request.trim() } : {}),
        ...(model.trim() ? { model: model.trim() } : {}),
        ...(reasoning ? { reasoning } : {}),
      }),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ["runs"] })
      navigate(runPath(result.runId))
    },
  })

  if (isLoading) return <p className="text-sm text-ink-faint">loading repositories…</p>
  if (configurable.length === 0) {
    return (
      <div className="rounded-lg border border-line bg-surface-raised px-4 py-10 text-center text-sm text-ink-dim">
        You have write access to no repository the bot is installed on.
      </div>
    )
  }

  const selected = repository || configurable[0]!.fullName
  const selectedTask = TASKS.find((entry) => entry.id === task)

  return (
    <div className="flex max-w-3xl flex-col gap-5">
      <header>
        <h1 className="text-lg font-semibold">Launch a run</h1>
        <p className="text-xs text-ink-faint">Starts the same workflow a comment does. The run appears here as soon as it reports.</p>
      </header>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="repository">
          <select
            value={selected}
            onChange={(event) => setRepository(event.target.value)}
            className="w-full rounded-md border border-line bg-surface-raised px-2 py-1.5 font-mono text-xs text-ink outline-none focus:border-accent"
          >
            {configurable.map((repo) => (
              <option key={repo.fullName} value={repo.fullName}>
                {repo.fullName}
              </option>
            ))}
          </select>
        </Field>

        <Field label="issue or pull request (optional)">
          <input
            value={threadNumber}
            onChange={(event) => setThreadNumber(event.target.value.replace(/[^0-9]/g, ""))}
            placeholder="123"
            inputMode="numeric"
            className="w-full rounded-md border border-line bg-surface-raised px-2 py-1.5 font-mono text-xs text-ink outline-none focus:border-accent"
          />
        </Field>
      </div>

      <Field label="task">
        <div className="grid gap-1.5 sm:grid-cols-2">
          {TASKS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              onClick={() => setTask(entry.id)}
              className={`rounded-md border px-3 py-2 text-left transition-colors ${
                task === entry.id ? "border-accent bg-accent-soft" : "border-line bg-surface-raised hover:border-ink-faint"
              }`}
            >
              <span className="block text-sm font-medium">{entry.label}</span>
              <span className="block text-[11px] leading-snug text-ink-faint">{entry.hint}</span>
            </button>
          ))}
        </div>
      </Field>

      <Field label="what to do">
        <textarea
          value={request}
          onChange={(event) => setRequest(event.target.value)}
          rows={4}
          placeholder={selectedTask?.id === "implement" ? "Describe the change. The bot creates the branch and opens the pull request." : "Ask a question or describe what to look at."}
          className="w-full resize-y rounded-md border border-line bg-surface-sunken px-3 py-2 text-sm text-ink outline-none focus:border-accent"
        />
      </Field>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="model (optional)">
          <input
            value={model}
            onChange={(event) => setModel(event.target.value)}
            placeholder="provider/model#variant"
            className="w-full rounded-md border border-line bg-surface-raised px-2 py-1.5 font-mono text-xs text-ink outline-none focus:border-accent"
          />
        </Field>
        <Field label="reasoning (optional)">
          <select
            value={reasoning}
            onChange={(event) => setReasoning(event.target.value)}
            className="w-full rounded-md border border-line bg-surface-raised px-2 py-1.5 font-mono text-xs text-ink outline-none focus:border-accent"
          >
            <option value="">configured</option>
            {REASONING.map((level) => (
              <option key={level} value={level}>
                {level}
              </option>
            ))}
          </select>
        </Field>
      </div>

      <div className="flex items-center gap-3">
        <Button variant="primary" onClick={() => launch.mutate()} busy={launch.isPending}>
          Launch
        </Button>
        {launch.error && <span className="text-xs text-bad">{(launch.error as Error).message}</span>}
      </div>
    </div>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-[10px] uppercase tracking-wider text-ink-faint">{label}</span>
      {children}
    </label>
  )
}
