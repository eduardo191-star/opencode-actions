/**
 * The only place the UI talks to the server.
 *
 * Kept in one module for two reasons: every call needs the same error handling
 * (a 401 is "signed out", not "the list is empty"), and a fetch scattered through
 * components is where session handling goes wrong first.
 */

import type { ConfigOptions, RepoAccess, RunDetail, RunSummary, Viewer } from "@shared/protocol"

/** An error the UI can show. `status` lets the caller distinguish 401 from 500. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = "ApiError"
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    // The session is an HttpOnly cookie, so the request has to say so. On the
    // same origin that is the default, but `wrangler dev` puts the UI on another
    // port and the distinction becomes real.
    credentials: "same-origin",
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  })

  if (response.status === 204) return null as T

  const text = await response.text()
  let data: unknown = null
  if (text) {
    try {
      data = JSON.parse(text) as unknown
    } catch {
      data = null
    }
  }

  if (!response.ok) {
    const message = (data as { error?: string } | null)?.error ?? response.statusText
    throw new ApiError(message || `request failed (${response.status})`, response.status)
  }
  return data as T
}

// -------------------------------------------------------------- auth

export const auth = {
  /** A full navigation, not a fetch: GitHub's consent page cannot be fetched. */
  loginUrl: "/api/auth/login",
  logout: () => request<{ ok: true }>("/api/auth/logout", { method: "POST" }),
}

export const me = () => request<{ viewer: Viewer | null }>("/api/me")

// ------------------------------------------------------------ repositories

export const listRepos = () => request<{ repos: RepoAccess[] }>("/api/repos")

// -------------------------------------------------------------- runs

export interface NewRun {
  repository: string
  task?: string
  threadNumber?: number
  request?: string
  model?: string
  reasoning?: string
  agent?: string
}

export const listRuns = (repository?: string, limit = 50) =>
  request<{ runs: RunSummary[] }>(`/api/runs?${new URLSearchParams({ ...(repository ? { repository } : {}), limit: String(limit) })}`)

export const runDetail = (id: number) => request<{ run: RunSummary; trace: RunDetail["trace"] }>(`/api/runs/${id}`)

export const startRun = (run: NewRun) => request<{ runId: number; traceKey: string }>("/api/runs", { method: "POST", body: JSON.stringify(run) })

export const cancelRun = (id: number) => request<{ ok: true }>(`/api/runs/${id}/cancel`, { method: "POST" })

export const actionRuns = (repository: string, limit = 15) =>
  request<{ runs: { id: number; status: string; conclusion: string | null; created_at: string; html_url: string; event: string }[] }>(
    `/api/actions?${new URLSearchParams({ repository, limit: String(limit) })}`,
  )

// -------------------------------------------------------------- config

export interface ConfigFile {
  body: string
  sha: string | null
  repository: string
  path: string
}

export interface Revision {
  id: number
  commit_sha: string | null
  author: string | null
  created_at: string
  size: number
}

export const readConfig = (repository: string) => request<ConfigFile>(`/api/config?${new URLSearchParams({ repository })}`)

export const saveConfig = (input: { repository: string; body: string; sha?: string; message?: string; branch?: string }) =>
  request<{ ok: true; sha: string }>("/api/config", { method: "PUT", body: JSON.stringify(input) })

export const listRevisions = (repository: string) =>
  request<{ revisions: Revision[] }>(`/api/config/revisions?${new URLSearchParams({ repository })}`)

export const readRevision = (id: number) => request<{ body: string }>(`/api/config/revisions/${id}`)

// -------------------------------------------------------------- stats

export interface RepoStats {
  repository: string
  runs: number
  succeeded: number
  failed: number
  cost: number
  tokens: number
  cached: number
  last_run: string
}

export const allStats = () => request<{ stats: RepoStats[] }>("/api/stats")

// ------------------------------------------------------ the editor's options

/**
 * What the editor offers as choices instead of free text.
 *
 * Populated from the bot's published facts rather than hand-maintained here: a
 * model that does not exist in the list is one the bot cannot run, and a hard-coded
 * menu drifts from that within a release.
 */
export const options: ConfigOptions = {
  models: [],
  commands: [],
  tasks: ["review", "issues", "autofix", "commands", "describe", "implement"],
  agents: [],
  mcpServers: [],
  skills: [],
}
