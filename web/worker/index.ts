/**
 * The dashboard's API.
 *
 * Five rules shape every route here:
 *
 *   1. **The browser never holds a GitHub token.** It holds a session cookie; the
 *      Worker holds the token and makes every GitHub call. A page that is
 *      XSS'd can act within the session, but the token is not something to steal
 *      and reuse elsewhere.
 *   2. **Authorization is the person's, not the app's.** The app is installed on
 *      more repositories than any one person should configure. Every write checks
 *      the *user's* permission on that repository.
 *   3. **Every route returns JSON or a redirect**, never HTML with data in it.
 *   4. **A failed GitHub call is reported as a failure**, not as an empty list:
 *      "no runs" and "GitHub refused" look identical in a table otherwise.
 *   5. **The trace ingest is the one unauthenticated surface.** It is signed with
 *      a shared secret and a timestamp, because the caller is a workflow with no
 *      session.
 */

import { Hono } from "hono"
import { deleteCookie, getCookie, setCookie } from "hono/cookie"
import { HTTPException } from "hono/http-exception"

import {
  authorizeUrl,
  clearCookieHeader,
  cookieHeader,
  createSession,
  destroySession,
  exchangeCode,
  fetchUser,
  readSession,
  sqliteNow,
  type Env,
  type Session,
} from "./oauth.js"
import { constantTimeEqual, randomId } from "./crypto.js"
import {
  dispatchBot,
  listRuns,
  listUserRepos,
  readFile,
  userPermission,
  writeFile,
  type Repo,
} from "./github.js"
import type { RunStatus, RunSummary, StoredTraceEvent, TraceEvent, Viewer } from "../shared/protocol.js"

export interface Variables {
  session: Session
}

/**
 * The Durable Object class has to be exported from the Worker's entry point:
 * wrangler finds it by name in this module, and a class defined elsewhere is a
 * deployment error that reads like a missing binding.
 */
export { Room } from "./room.js"

const app = new Hono<{ Bindings: Env; Variables: Variables }>()

/**
 * One address per deployment.
 *
 * The workers.dev hostname keeps serving the same bundle after the custom domain
 * is attached, and the OAuth callback is registered against **one** of them. So a
 * stale tab on the other renders a page whose sign-in button is refused by GitHub
 * with a `redirect_uri` mismatch — which looks like a broken button, because
 * nothing happens when it is clicked.
 *
 * Redirecting from any other hostname to the configured one removes the stale-tab
 * failure entirely. `/api/health` is exempt: the deploy workflow checks it before
 * DNS for the custom domain has settled.
 */
const CANONICAL = "bot.echosmart.me"

app.use("*", async (c, next) => {
  const url = new URL(c.req.url)
  if (url.hostname !== CANONICAL && !url.pathname.startsWith("/api/health")) {
    // `308` keeps the method and body; a plain `301` would turn a POST into a GET
    // in some clients.
    return c.redirect(`https://${CANONICAL}${url.pathname}${url.search}`, 308)
  }
  await next()
})

// ------------------------------------------------------------------ helpers

/** Every route that needs a person goes through this. */
async function requireSession(c: { env: Env; req: { raw: Request } }): Promise<Session> {
  const session = await readSession(c.env, getCookie(c as never, "oc_session"))
  if (!session) throw new HTTPException(401, { message: "not signed in" })
  return session
}

/**
 * The tasks a run can be, and the agent that carries each.
 *
 * This mirror of `src/compile.ts` is intentional and small: the dashboard offers
 * a list, and a stale entry is a menu item that fails. It is asserted by a test
 * that imports the bot's own `TASK_MODES`.
 */
const TASKS = ["review", "issues", "autofix", "commands", "describe", "implement"] as const

/** A thread number or `null`, from a string that GitHub sent. */
function numberOrNull(value: unknown): number | null {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null
}

function runsFrom(row: Record<string, unknown>): RunSummary {
  return {
    id: Number(row.id),
    repository: String(row.repository),
    githubRunId: row.github_run_id == null ? null : Number(row.github_run_id),
    trigger: String(row.trigger) as RunSummary["trigger"],
    threadNumber: row.thread_number == null ? null : Number(row.thread_number),
    task: (row.task as RunSummary["task"]) ?? null,
    agent: (row.agent as string | null) ?? null,
    model: (row.model as string | null) ?? null,
    reasoning: (row.reasoning as string | null) ?? null,
    status: String(row.status) as RunStatus,
    branch: (row.branch as string | null) ?? null,
    request: (row.request as string | null) ?? null,
    startedAt: String(row.started_at),
    finishedAt: (row.finished_at as string | null) ?? null,
    durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
    costUsd: row.cost_usd == null ? null : Number(row.cost_usd),
    tokens: {
      input: row.tokens_input == null ? undefined : Number(row.tokens_input),
      output: row.tokens_output == null ? undefined : Number(row.tokens_output),
      reasoning: row.tokens_reasoning == null ? undefined : Number(row.tokens_reasoning),
      cacheRead: row.tokens_cache_read == null ? undefined : Number(row.tokens_cache_read),
      cacheWrite: row.tokens_cache_write == null ? undefined : Number(row.tokens_cache_write),
    },
    error: (row.error as string | null) ?? null,
    answer: (row.answer as string | null) ?? null,
    traceKey: (row.trace_key as string | null) ?? null,
  }
}

/**
 * A version and a schema probe, without a session.
 *
 * The deploy workflow calls this after uploading: an upload that succeeded but a
 * binding that is not provisioned fails on the first query, not on the push, so
 * "deployed" is only true once something has read the database.
 */
app.get("/api/health", async (c) => {
  try {
    await c.env.DB.prepare("SELECT 1 FROM runs LIMIT 1").all()
  } catch (error) {
    return c.json({ ok: false, database: (error as Error).message }, 503)
  }
  return c.json({ ok: true, database: "ok", now: new Date().toISOString() })
})

// -------------------------------------------------------------- authentication

app.get("/api/auth/login", (c) => {
  // The state is signed into the cookie that the callback checks, so a login
  // started on one browser cannot be completed on another (login CSRF).
  const state = randomId(16)
  setCookie(c, "oc_state", state, { httpOnly: true, sameSite: "Lax", secure: new URL(c.req.url).protocol === "https:", maxAge: 600, path: "/" })
  return c.redirect(authorizeUrl(c.env, new URL(c.req.url), state))
})

app.get("/api/auth/callback", async (c) => {
  const url = new URL(c.req.url)
  const code = url.searchParams.get("code")
  const state = url.searchParams.get("state")
  const expected = getCookie(c, "oc_state")
  deleteCookie(c, "oc_state", { path: "/" })

  if (!code || !state || !expected || state !== expected) {
    return c.redirect("/?error=state")
  }

  const exchanged = await exchangeCode(c.env, url, code)
  if ("error" in exchanged) return c.redirect(`/?error=${encodeURIComponent(exchanged.error)}`)

  const user = await fetchUser(exchanged.token)
  if (!user) return c.redirect("/?error=profile")

  const cookie = await createSession(c.env, user, exchanged.token, exchanged.scope)
  c.header("Set-Cookie", cookieHeader(cookie, url.protocol === "https:"))
  return c.redirect("/")
})

app.post("/api/auth/logout", async (c) => {
  const session = await readSession(c.env, getCookie(c, "oc_session"))
  if (session) await destroySession(c.env, session.sessionId)
  c.header("Set-Cookie", clearCookieHeader())
  return c.json({ ok: true })
})

app.get("/api/me", async (c) => {
  const session = await readSession(c.env, getCookie(c, "oc_session"))
  if (!session) return c.json({ viewer: null }, 200)
  const user = await fetchUser(session.token)
  const viewer: Viewer = {
    login: session.login,
    name: user?.name ?? null,
    avatarUrl: user?.avatar_url ?? null,
  }
  return c.json({ viewer })
})

// ------------------------------------------------------------------ repositories

/**
 * The repositories the bot can act on **and** the person can configure.
 *
 * Both conditions, not either: the app being installed gives the bot access, and
 * the person's permission gives them the right to change it. The intersection is
 * the list — a repository in only one set is exactly the case that would let
 * someone configure a repository they should not.
 */
app.get("/api/repos", async (c) => {
  const session = await requireSession(c)
  const repos = await listUserRepos(session.token)

  const visible = repos
    .map((repo) => ({ repo, permission: permissionOf(repo) }))
    .filter((entry): entry is { repo: Repo; permission: string } => entry.permission !== null)
    .map(({ repo, permission }) => ({
      fullName: repo.full_name,
      owner: repo.owner.login,
      name: repo.name,
      private: repo.private,
      defaultBranch: repo.default_branch,
      permission,
      // `push` is the line: triage and pull cannot change a repository, and the
      // bot's writes are changes to it.
      canConfigure: permission === "admin" || permission === "maintain" || permission === "push",
    }))
    .sort((a, b) => Number(b.canConfigure) - Number(a.canConfigure) || a.fullName.localeCompare(b.fullName))

  return c.json({ repos: visible })
})

function permissionOf(repo: Repo): string | null {
  const p = repo.permissions ?? {}
  if (p.admin) return "admin"
  if (p.maintain) return "maintain"
  if (p.push) return "push"
  if (p.triage) return "triage"
  if (p.pull) return "pull"
  // `/user/repos` omits `permissions` for public repositories the person does not
  // collaborate on; they can still read it, which is `pull`.
  return repo.private ? null : "pull"
}

/** Re-check on every write. The list is cached by the browser; permission is not. */
async function assertCanConfigure(session: Session, repository: string): Promise<void> {
  const permission = await userPermission(session.token, repository)
  if (permission !== "admin" && permission !== "maintain" && permission !== "push") {
    throw new HTTPException(403, { message: `you do not have write access to ${repository}` })
  }
}

// ----------------------------------------------------------------------- runs

app.get("/api/runs", async (c) => {
  const session = await requireSession(c)
  const repository = c.req.query("repository")
  const limit = Math.min(Number(c.req.query("limit") ?? 50), 200)

  if (!repository) {
    const rows = await c.env.DB.prepare(
      `SELECT * FROM runs ORDER BY started_at DESC LIMIT ?`,
    )
      .bind(limit)
      .all<Record<string, unknown>>()
    return c.json({ runs: (rows.results ?? []).map(runsFrom) })
  }

  // Reading the run list is allowed for anyone who can see the repository.
  if (!(await userPermission(session.token, repository))) {
    throw new HTTPException(403, { message: `you cannot see ${repository}` })
  }

  const rows = await c.env.DB.prepare(`SELECT * FROM runs WHERE repository = ? ORDER BY started_at DESC LIMIT ?`)
    .bind(repository, limit)
    .all<Record<string, unknown>>()
  return c.json({ runs: (rows.results ?? []).map(runsFrom) })
})

app.get("/api/runs/:id", async (c) => {
  const session = await requireSession(c)
  const id = Number(c.req.param("id"))

  const run = await c.env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(id).first<Record<string, unknown>>()
  if (!run) throw new HTTPException(404, { message: "no such run" })
  if (!(await userPermission(session.token, String(run.repository)))) {
    throw new HTTPException(403, { message: `you cannot see ${run.repository}` })
  }

  const events = await c.env.DB.prepare("SELECT seq, kind, payload, at FROM trace_events WHERE run_id = ? ORDER BY seq")
    .bind(id)
    .all<{ seq: number; kind: string; payload: string; at: string }>()

  const trace: StoredTraceEvent[] = (events.results ?? []).map((row) => ({
    ...({ kind: row.kind, payload: JSON.parse(row.payload) } as TraceEvent),
    seq: row.seq,
    at: row.at,
  }))

  return c.json({ run: runsFrom(run), trace })
})

/**
 * Start a run.
 *
 * The dispatch payload is the same shape the webhook worker sends, so a button
 * here and a comment on an issue go through one path. Building a second shape
 * would mean two code paths in the CLI and two sets of bugs.
 */
app.post("/api/runs", async (c) => {
  const session = await requireSession(c)
  const body = await c.req.json<{
    repository?: string
    task?: string
    threadNumber?: number
    request?: string
    model?: string
    reasoning?: string
    agent?: string
  }>()

  const repository = body.repository
  if (!repository) throw new HTTPException(400, { message: "repository is required" })
  await assertCanConfigure(session, repository)

  const task = body.task && (TASKS as readonly string[]).includes(body.task) ? body.task : "commands"
  const overrides = [body.model ? `--model ${body.model}` : "", body.reasoning ? `--reasoning ${body.reasoning}` : ""]
    .filter(Boolean)
    .join(" ")
  const request = [body.request ?? "", overrides].filter(Boolean).join(" ")

  const traceKey = randomId(12)
  const inserted = await c.env.DB.prepare(
    `INSERT INTO runs (repository, trigger, thread_number, task, agent, model, reasoning, status, request, trace_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
  )
    .bind(
      repository,
      body.threadNumber ? "issue" : "manual",
      body.threadNumber ?? null,
      task,
      body.agent ?? null,
      body.model ?? null,
      body.reasoning ?? null,
      request.slice(0, 2000),
      traceKey,
    )
    .run()

  const runId = Number(inserted.meta.last_row_id)

  const dispatched = await dispatchBot(session.token, repository, {
    event: "manual",
    payload: {
      action: "created",
      repository: { full_name: repository, name: repository.split("/")[1], owner: { login: repository.split("/")[0] } },
      issue: body.threadNumber ? { number: body.threadNumber } : undefined,
      request,
      task,
      traceKey,
      runId,
    },
  })

  if (!dispatched.ok) {
    // Marked rather than deleted: the person should see that the attempt failed
    // and why, not have it vanish from the list.
    await c.env.DB.prepare(`UPDATE runs SET status = 'failed', error = ? WHERE id = ?`)
      .bind(dispatched.message ?? "GitHub refused the dispatch", runId)
      .run()
    throw new HTTPException(502, { message: dispatched.message ?? "GitHub refused the dispatch" })
  }

  return c.json({ runId, traceKey })
})

app.post("/api/runs/:id/cancel", async (c) => {
  const session = await requireSession(c)
  const id = Number(c.req.param("id"))
  const run = await c.env.DB.prepare("SELECT repository, github_run_id FROM runs WHERE id = ?").bind(id).first<{ repository: string; github_run_id: number | null }>()
  if (!run) throw new HTTPException(404, { message: "no such run" })
  await assertCanConfigure(session, run.repository)

  await c.env.DB.prepare(`UPDATE runs SET status = 'cancelled', finished_at = ? WHERE id = ?`).bind(sqliteNow(), id).run()
  return c.json({ ok: true })
})

/** The Actions runs for a repository, for the live status GitHub owns. */
app.get("/api/actions", async (c) => {
  const session = await requireSession(c)
  const repository = c.req.query("repository")
  if (!repository) throw new HTTPException(400, { message: "repository is required" })
  if (!(await userPermission(session.token, repository))) throw new HTTPException(403, { message: "no access" })
  const runs = await listRuns(session.token, repository, Number(c.req.query("limit") ?? 15))
  return c.json({ runs })
})

// ---------------------------------------------------------------------- trace

/**
 * Where a workflow reports what a run is doing.
 *
 * Signed, not sessioned: the caller is a GitHub Actions job. The signature covers
 * the body and a timestamp, so a captured request cannot be replayed with
 * different events or hours later.
 *
 * Events are appended in one statement per batch. One row per event with one
 * INSERT each would be 150 writes for a run; SQLite batches a multi-row insert
 * into a single write.
 */
app.post("/api/trace", async (c) => {
  const timestamp = c.req.header("x-trace-timestamp") ?? ""
  const signature = c.req.header("x-trace-signature") ?? ""
  const body = await c.req.text()

  // Five minutes: long enough for a slow network, short enough that a request
  // captured in a log cannot be useful later.
  if (!timestamp || Math.abs(Date.now() - Number(timestamp)) > 5 * 60 * 1000) {
    throw new HTTPException(401, { message: "stale trace request" })
  }

  const expected = await hmacHex(c.env.TRACE_SECRET, `${timestamp}.${body}`)
  if (!constantTimeEqual(expected, signature)) {
    throw new HTTPException(401, { message: "bad trace signature" })
  }

  const payload = JSON.parse(body) as {
    repository: string
    traceKey: string
    runId?: number
    events: TraceEvent[]
    /** Present only on the final batch: how the run ended. */
    outcome?: { status: "succeeded" | "failed" | "cancelled"; error?: string; answer?: string; durationMs?: number }
  }
  if (!payload.repository || !payload.traceKey || !Array.isArray(payload.events)) {
    throw new HTTPException(400, { message: "repository, traceKey and events are required" })
  }

  const run = await findOrCreateRun(c.env, payload.repository, payload.traceKey, payload.runId)
  if (!run) throw new HTTPException(500, { message: "could not record the run" })

  if (payload.events.length) {
    // Five columns, five markers. Four here is what made every ingest fail with a
    // binding count mismatch the handler could only report as a 500.
    const placeholders = payload.events.map(() => "(?, ?, ?, ?, ?)").join(",")
    const statement = c.env.DB.prepare(`INSERT INTO trace_events (run_id, seq, kind, payload, at) VALUES ${placeholders}`)
    const values: unknown[] = []
    for (const event of payload.events) {
      const raw = event as TraceEvent & { seq?: number }
      values.push(run.id, raw.seq ?? 0, raw.kind, JSON.stringify(raw.payload), sqliteNow())
    }
    await statement.bind(...values).run()
  }

  // The last step's numbers are the run's numbers, and the text after it is the
  // answer. Written on every batch so a run that dies still shows what it reached.
  const summary = summarise(payload.events)
  if (summary) {
    await c.env.DB.prepare(
      `UPDATE runs SET status = 'running', agent = COALESCE(?, agent), model = COALESCE(?, model),
         cost_usd = COALESCE(?, cost_usd), tokens_input = COALESCE(?, tokens_input),
         tokens_output = COALESCE(?, tokens_output), tokens_reasoning = COALESCE(?, tokens_reasoning),
         tokens_cache_read = COALESCE(?, tokens_cache_read), tokens_cache_write = COALESCE(?, tokens_cache_write)
       WHERE id = ?`,
    )
      .bind(
        summary.agent ?? null,
        summary.model ?? null,
        summary.cost ?? null,
        summary.tokens.input ?? null,
        summary.tokens.output ?? null,
        summary.tokens.reasoning ?? null,
        summary.tokens.cacheRead ?? null,
        summary.tokens.cacheWrite ?? null,
        run.id,
      )
      .run()
  }

  // The final batch closes the row. Written after the events so the trace is
  // complete before a reader sees "succeeded" and stops refreshing.
  if (payload.outcome) {
    await c.env.DB.prepare(
      `UPDATE runs SET status = ?, error = COALESCE(?, error), answer = COALESCE(?, answer),
         duration_ms = COALESCE(?, duration_ms), finished_at = datetime('now')
       WHERE id = ?`,
    )
      .bind(
        payload.outcome.status,
        payload.outcome.error ?? null,
        payload.outcome.answer ?? null,
        payload.outcome.durationMs ?? null,
        run.id,
      )
      .run()
  }

  return c.json({ ok: true, runId: run.id })
})

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message))
  return [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

interface RunRow {
  id: number
  status: string | null
}

async function findOrCreateRun(env: Env, repository: string, traceKey: string, runId?: number): Promise<RunRow | null> {
  if (runId) {
    const existing = await env.DB.prepare("SELECT id, status FROM runs WHERE id = ?").bind(runId).first<RunRow>()
    if (existing) return existing
  }
  const byKey = await env.DB.prepare("SELECT id, status FROM runs WHERE trace_key = ?").bind(traceKey).first<RunRow>()
  if (byKey) return byKey

  // A run started by a comment, not by the dashboard: the row is created on the
  // first batch. `ON CONFLICT` makes two batches racing for it harmless.
  const inserted = await env.DB.prepare(
    `INSERT INTO runs (repository, trigger, task, status, trace_key) VALUES (?, 'manual', 'commands', 'running', ?)
     ON CONFLICT(trace_key) DO UPDATE SET status = 'running'`,
  )
    .bind(repository, traceKey)
    .run()
  return { id: Number(inserted.meta.last_row_id), status: "running" }
}

/** The most recent step's numbers, or null when the batch had none. */
function summarise(events: TraceEvent[]) {
  let agent: string | undefined
  let model: string | undefined
  let cost: number | undefined
  let tokens: TraceEvent extends never ? never : NonNullable<Extract<TraceEvent, { kind: "step" }>["payload"]["tokens"]> | undefined
  let lastStep: number | undefined

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!
    if (event.kind === "step" && event.payload.tokens) {
      tokens = event.payload.tokens
      lastStep = i
      break
    }
  }

  for (const event of events) {
    if (event.kind !== "step") continue
    if (event.payload.agent) agent = event.payload.agent
    if (event.payload.model) model = event.payload.model
    if (typeof event.payload.cost === "number") cost = (cost ?? 0) + event.payload.cost
  }

  if (tokens === undefined && agent === undefined && cost === undefined) return null
  return { agent, model, cost, tokens: tokens ?? {} }
}

// ------------------------------------------------------------------ config

app.get("/api/config", async (c) => {
  const session = await requireSession(c)
  const repository = c.req.query("repository") ?? c.env.CONFIG_REPO
  if (!(await userPermission(session.token, repository))) throw new HTTPException(403, { message: "no access" })

  const file = await readFile(session.token, repository, c.env.CONFIG_PATH)
  if (!file) return c.json({ body: "", sha: null, repository, path: c.env.CONFIG_PATH })

  return c.json({ body: file.content, sha: file.sha, repository, path: c.env.CONFIG_PATH })
})

/**
 * Save the configuration.
 *
 * Written to a branch and opened as a pull request when the person asks, or
 * straight to the default branch when they do not. The repository is the only
 * thing that has to be true: the file is opaque here, because validating YAML in
 * the Worker would duplicate what the bot already does at load time, and a second
 * validator that disagrees is worse than none.
 */
app.put("/api/config", async (c) => {
  const session = await requireSession(c)
  const body = await c.req.json<{ repository?: string; body?: string; sha?: string; message?: string; branch?: string }>()

  const repository = body.repository ?? c.env.CONFIG_REPO
  await assertCanConfigure(session, repository)
  if (typeof body.body !== "string") throw new HTTPException(400, { message: "body is required" })
  if (body.body.length > 512 * 1024) throw new HTTPException(413, { message: "the configuration is too large" })

  const current = await readFile(session.token, repository, c.env.CONFIG_PATH)
  const message = body.message?.trim() || "config: update from the dashboard"

  const written = await writeFile(session.token, repository, c.env.CONFIG_PATH, body.body, message, current?.sha, body.branch)
  if (!written) throw new HTTPException(502, { message: "GitHub refused the write" })

  // Keep the previous body, so the page can offer "revert" without a git client.
  if (current) {
    await c.env.DB.prepare(`INSERT INTO config_revisions (repository, path, body, commit_sha, author) VALUES (?, ?, ?, ?, ?)`)
      .bind(repository, c.env.CONFIG_PATH, current.content, written.sha, session.login)
      .run()
  }

  return c.json({ ok: true, sha: written.sha })
})

app.get("/api/config/revisions", async (c) => {
  const session = await requireSession(c)
  const repository = c.req.query("repository") ?? c.env.CONFIG_REPO
  if (!(await userPermission(session.token, repository))) throw new HTTPException(403, { message: "no access" })

  const rows = await c.env.DB.prepare(
    `SELECT id, commit_sha, author, created_at, length(body) AS size
     FROM config_revisions WHERE repository = ? AND path = ? ORDER BY created_at DESC LIMIT 30`,
  )
    .bind(repository, c.env.CONFIG_PATH)
    .all<{ id: number; commit_sha: string | null; author: string | null; created_at: string; size: number }>()

  return c.json({ revisions: rows.results ?? [] })
})

app.get("/api/config/revisions/:id", async (c) => {
  const session = await requireSession(c)
  const id = Number(c.req.param("id"))
  const row = await c.env.DB.prepare("SELECT repository, body FROM config_revisions WHERE id = ?").bind(id).first<{ repository: string; body: string }>()
  if (!row) throw new HTTPException(404, { message: "no such revision" })
  if (!(await userPermission(session.token, row.repository))) throw new HTTPException(403, { message: "no access" })
  return c.json({ body: row.body })
})

// ------------------------------------------------------------------ stats

/** Totals per repository, for the dashboard's opening view. */
app.get("/api/stats", async (c) => {
  await requireSession(c)
  const rows = await c.env.DB.prepare(
    `SELECT repository,
            COUNT(*) AS runs,
            SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
            SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
            SUM(COALESCE(cost_usd, 0)) AS cost,
            SUM(COALESCE(tokens_input, 0) + COALESCE(tokens_output, 0) + COALESCE(tokens_reasoning, 0)) AS tokens,
            SUM(COALESCE(tokens_cache_read, 0)) AS cached,
            MAX(started_at) AS last_run
     FROM runs GROUP BY repository ORDER BY runs DESC LIMIT 50`,
  ).all<Record<string, unknown>>()
  return c.json({ stats: rows.results ?? [] })
})

// ------------------------------------------------------------------ errors

app.onError((error, c) => {
  if (error instanceof HTTPException) {
    return c.json({ error: error.message }, error.status)
  }
  // Anything unexpected is logged with its message and answered without the
  // stack: a stack trace in a JSON response is a hint for an attacker and noise
  // for the person reading it.
  console.error("unhandled", error)
  return c.json({ error: "the dashboard hit an unexpected error" }, 500)
})

app.notFound((c) => {
  // An unknown `/api/...` is a 404 for the client to handle; anything else is the
  // single-page app, which routes to itself.
  if (c.req.path.startsWith("/api/")) return c.json({ error: "no such endpoint" }, 404)
  return c.env.ASSETS.fetch(c.req.raw)
})

export default app

// --------------------------------------------------------------------- live

/**
 * The live room for a run.
 *
 * Two callers, authenticated differently, into one Durable Object:
 *
 *   - a **viewer** arrives with a session cookie. The Worker checks the session
 *     and that the person can see the repository, then forwards with their login
 *     in a header the object trusts.
 *   - a **runner** arrives from a GitHub Actions job, which has no cookie. It
 *     carries `?key=<traceKey>&ts=<ms>&sig=<hmac>` over `key.ts`, the same secret
 *     the trace ingest uses. A signed URL and not a handshake because a Worker
 *     cannot read a WebSocket's first message before accepting it.
 *
 * The object is addressed by the trace key, so a run and its watchers share a
 * room and nothing else does.
 */
app.get("/api/room/:key", async (c) => {
  const key = c.req.param("key")
  if (c.req.header("upgrade") !== "websocket") {
    // A plain GET is a state check: is this run live, and how many are watching.
    const id = c.env.ROOM.idFromName(key)
    return c.env.ROOM.get(id).fetch(c.req.raw)
  }

  const role = c.req.query("role") ?? "viewer"

  if (role === "runner") {
    const timestamp = c.req.query("ts") ?? ""
    const signature = c.req.query("sig") ?? ""
    if (!timestamp || Math.abs(Date.now() - Number(timestamp)) > 15 * 60 * 1000) {
      throw new HTTPException(401, { message: "stale runner link" })
    }
    const expected = await hmacHex(c.env.TRACE_SECRET, `${key}.${timestamp}`)
    if (!constantTimeEqual(expected, signature)) throw new HTTPException(401, { message: "bad runner signature" })

    const id = c.env.ROOM.idFromName(key)
    return c.env.ROOM.get(id).fetch(c.req.raw)
  }

  // A viewer: the same question the run page asks, through the same session.
  const session = await requireSession(c)
  const run = await c.env.DB.prepare("SELECT repository FROM runs WHERE trace_key = ?").bind(key).first<{ repository: string }>()
  if (!run) throw new HTTPException(404, { message: "no such run" })
  if (!(await userPermission(session.token, run.repository))) {
    throw new HTTPException(403, { message: `you cannot see ${run.repository}` })
  }

  // Forwarded with the identity the object needs and nothing else: the session
  // token must not travel into the object's memory, where a hibernated room would
  // hold it.
  const forwarded = new Request(c.req.raw)
  forwarded.headers.set("x-viewer-login", session.login)
  const id = c.env.ROOM.idFromName(key)
  return c.env.ROOM.get(id).fetch(forwarded)
})

/**
 * The runner's live link, minted when the run starts.
 *
 * The CLI calls this with the same HMAC it uses for ingest, so one secret covers
 * both directions and there is no second credential to rotate.
 */
app.post("/api/room/:key/ticket", async (c) => {
  const key = c.req.param("key")
  const body = await c.req.text()
  const timestamp = c.req.header("x-trace-timestamp") ?? ""
  const signature = c.req.header("x-trace-signature") ?? ""

  if (!timestamp || Math.abs(Date.now() - Number(timestamp)) > 5 * 60 * 1000) {
    throw new HTTPException(401, { message: "stale request" })
  }
  if (!constantTimeEqual(await hmacHex(c.env.TRACE_SECRET, `${timestamp}.${body}`), signature)) {
    throw new HTTPException(401, { message: "bad signature" })
  }

  // The ticket is the URL the runner connects to. Fifteen minutes is the window
  // between minting and connecting, which is a job startup, not a session.
  //
  // The row id rides along so the room can update the run by primary key instead
  // of scanning by trace key. It is looked up here, not trusted from the caller:
  // the signature proves the request came from a run, not that its claimed id is
  // its own.
  const row = await c.env.DB.prepare("SELECT id FROM runs WHERE trace_key = ?").bind(key).first<{ id: number }>()
  const ts = String(Date.now())
  const sig = await hmacHex(c.env.TRACE_SECRET, `${key}.${ts}`)
  const suffix = row ? `&runId=${row.id}` : ""
  return c.json({ url: `/api/room/${key}?role=runner&ts=${ts}&sig=${sig}${suffix}` })
})
