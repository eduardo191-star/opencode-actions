import { describe, expect, it } from "vitest"
import worker, { Room } from "../worker/index"

function makeFakeDb() {
  const runs: Array<Record<string, any>> = []
  const traceEvents: Array<Record<string, any>> = []
  let nextRunId = 1

  const execStmt = (sql: string, bindings: any[]) => {
    // Assert Cloudflare D1's 100 bound parameters limit is never exceeded
    if (bindings.length > 100) {
      throw new Error(`D1_ERROR: too many SQL variables (${bindings.length} > 100)`)
    }
    const norm = sql.replace(/\s+/g, " ").trim()

    if (norm === "SELECT 1 FROM runs LIMIT 1") {
      return { results: [], meta: { last_row_id: 0, changes: 0 } }
    }
    if (norm.startsWith("SELECT id, status FROM runs WHERE id = ?")) {
      const row = runs.find((r) => r.id === bindings[0])
      return { results: row ? [{ id: row.id, status: row.status }] : [], meta: {} }
    }
    if (norm.startsWith("SELECT id, status FROM runs WHERE trace_key = ?")) {
      const row = runs.find((r) => r.trace_key === bindings[0])
      return { results: row ? [{ id: row.id, status: row.status }] : [], meta: {} }
    }
    if (norm.startsWith("INSERT INTO runs (repository, github_run_id")) {
      const [repository, github_run_id, trigger, thread_number, task, branch, request, trace_key] = bindings
      let existing = runs.find((r) => r.trace_key === trace_key)
      if (!existing) {
        existing = {
          id: nextRunId++,
          repository,
          github_run_id,
          trigger,
          thread_number,
          task,
          agent: null,
          model: null,
          reasoning: null,
          status: "running",
          branch,
          request,
          trace_key,
          started_at: "2026-12-04 00:00:00",
          finished_at: null,
          duration_ms: null,
          cost_usd: null,
          tokens_input: null,
          tokens_output: null,
          tokens_reasoning: null,
          tokens_cache_read: null,
          tokens_cache_write: null,
          error: null,
          answer: null,
        }
        runs.push(existing)
        return { results: [], meta: { last_row_id: existing.id, changes: 1 } }
      }
      return { results: [], meta: { last_row_id: 0, changes: 1 } }
    }
    if (norm.startsWith("SELECT seq FROM trace_events WHERE run_id = ?")) {
      const [runId, minSeq, maxSeq] = bindings
      const results = traceEvents
        .filter((e) => e.run_id === runId && e.seq >= minSeq && e.seq <= maxSeq)
        .map((e) => ({ seq: e.seq }))
      return { results, meta: {} }
    }
    if (norm.startsWith("INSERT OR IGNORE INTO trace_events")) {
      for (let i = 0; i < bindings.length; i += 5) {
        const [run_id, seq, kind, payload, at] = bindings.slice(i, i + 5)
        if (!traceEvents.some((e) => e.run_id === run_id && e.seq === seq)) {
          traceEvents.push({ run_id, seq, kind, payload, at })
        }
      }
      return { results: [], meta: { changes: bindings.length / 5 } }
    }
    if (norm.startsWith("UPDATE runs SET github_run_id")) {
      const [githubRunId, branch, id] = bindings
      const row = runs.find((r) => r.id === id)
      if (row) {
        if (githubRunId != null) row.github_run_id = githubRunId
        if (branch != null) row.branch = branch
      }
      return { results: [], meta: { changes: row ? 1 : 0 } }
    }
    if (norm.startsWith("UPDATE runs SET status = 'running'")) {
      const [agent, model, costCheck, costVal, inCheck, inVal, outCheck, outVal, rCheck, rVal, crCheck, crVal, cwCheck, cwVal, id] = bindings
      const row = runs.find((r) => r.id === id)
      if (row) {
        row.status = "running"
        if (agent != null) row.agent = agent
        if (model != null) row.model = model
        if (costCheck != null) row.cost_usd = (row.cost_usd ?? 0) + costVal
        if (inCheck != null) row.tokens_input = (row.tokens_input ?? 0) + inVal
        if (outCheck != null) row.tokens_output = (row.tokens_output ?? 0) + outVal
        if (rCheck != null) row.tokens_reasoning = (row.tokens_reasoning ?? 0) + rVal
        if (crCheck != null) row.tokens_cache_read = (row.tokens_cache_read ?? 0) + crVal
        if (cwCheck != null) row.tokens_cache_write = (row.tokens_cache_write ?? 0) + cwVal
      }
      return { results: [], meta: { changes: 1 } }
    }
    if (norm.startsWith("UPDATE runs SET status = ?")) {
      const [status, error, answer, durationMs, id] = bindings
      const row = runs.find((r) => r.id === id)
      if (row) {
        row.status = status
        if (error != null) row.error = error
        if (answer != null) row.answer = answer
        if (durationMs != null) row.duration_ms = durationMs
        row.finished_at = "2026-12-04 00:01:00"
      }
      return { results: [], meta: { changes: 1 } }
    }
    return { results: [], meta: {} }
  }

  return {
    runs,
    traceEvents,
    prepare(sql: string) {
      let bound: any[] = []
      const stmt = {
        bind(...args: any[]) {
          bound = args
          return stmt
        },
        async all() {
          return execStmt(sql, bound)
        },
        async first() {
          return execStmt(sql, bound).results[0] ?? null
        },
        async run() {
          return execStmt(sql, bound)
        },
      }
      return stmt
    },
    async batch(statements: any[]) {
      const out = []
      for (const s of statements) out.push(await s.run())
      return out
    },
  }
}

async function signTrace(secret: string, body: string, ts = String(Date.now())) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}.${body}`))
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")
  return { ts, hex }
}

describe("dashboard worker", () => {
  it("rejects non-numeric trace timestamps", async () => {
    const db = makeFakeDb()
    const body = JSON.stringify({ repository: "o/r", traceKey: "k1", events: [] })
    const res = await worker.fetch(
      new Request("https://bot.echosmart.me/api/trace", {
        method: "POST",
        body,
        headers: { "x-trace-timestamp": "not-a-number", "x-trace-signature": "00" },
      }),
      { DB: db as any, TRACE_SECRET: "secret", SESSION_SECRET: "secret-secret-secret-secret-secret" } as any,
    )
    expect(res.status).toBe(401)
  })

  it("ingests >20 trace events under D1 parameter limits and accumulates multi-step tokens/cost", async () => {
    const db = makeFakeDb()
    const env = { DB: db as any, TRACE_SECRET: "secret", SESSION_SECRET: "secret-secret-secret-secret-secret" } as any

    const batch1Events = [
      { seq: 0, kind: "step", payload: { agent: "build", model: "free-pi/glm-5.3-flash" } },
      ...Array.from({ length: 24 }, (_, idx) => ({ seq: idx + 1, kind: "note", payload: { text: `n${idx}` } })),
      { seq: 25, kind: "step", payload: { reason: "tool-calls", cost: 0.01, tokens: { input: 100, output: 40, reasoning: 10, cacheRead: 20, cacheWrite: 5 } } },
    ]
    const body1 = JSON.stringify({ repository: "o/r", traceKey: "tk-1", githubRunId: 777, meta: { trigger: "issue", threadNumber: 12, task: "implement" }, events: batch1Events })
    const sig1 = await signTrace("secret", body1)
    const res1 = await worker.fetch(
      new Request("https://bot.echosmart.me/api/trace", {
        method: "POST",
        body: body1,
        headers: { "x-trace-timestamp": sig1.ts, "x-trace-signature": sig1.hex },
      }),
      env,
    )
    expect(res1.status).toBe(200)
    expect(db.traceEvents.length).toBe(26)

    const batch2Events = [
      // duplicate seq 25 must be ignored and not double-counted
      { seq: 25, kind: "step", payload: { reason: "tool-calls", cost: 0.01, tokens: { input: 100, output: 40 } } },
      { seq: 26, kind: "step", payload: { reason: "stop", cost: 0.02, tokens: { input: 200, output: 60, reasoning: 5, cacheRead: 30, cacheWrite: 0 } } },
    ]
    const body2 = JSON.stringify({ repository: "o/r", traceKey: "tk-1", events: batch2Events, outcome: { status: "succeeded", durationMs: 1234 } })
    const sig2 = await signTrace("secret", body2)
    const res2 = await worker.fetch(
      new Request("https://bot.echosmart.me/api/trace", {
        method: "POST",
        body: body2,
        headers: { "x-trace-timestamp": sig2.ts, "x-trace-signature": sig2.hex },
      }),
      env,
    )
    expect(res2.status).toBe(200)
    expect(db.runs[0]!.tokens_input).toBe(300)
    expect(db.runs[0]!.tokens_output).toBe(100)
    expect(db.runs[0]!.tokens_reasoning).toBe(15)
    expect(db.runs[0]!.tokens_cache_read).toBe(50)
    expect(db.runs[0]!.cost_usd).toBeCloseTo(0.03, 6)
    expect(db.runs[0]!.status).toBe("succeeded")
    expect(db.runs[0]!.github_run_id).toBe(777)
  })

  it("Room webSocketClose handles 1006/1001 close codes without throwing and arms alarm", async () => {
    const store = new Map<string, any>()
    let alarmAt: number | null = null
    const runnerSocket = {
      deserializeAttachment: () => ({ role: "runner" }),
      close(code: number) {
        if (code !== 1000 && (code < 3000 || code > 4999)) throw new RangeError(`Invalid close code ${code}`)
      },
      send() {},
    } as unknown as WebSocket

    store.set("status", "running")
    store.set("open", true)

    const room = new Room(
      {
        storage: {
          get: async (k: string) => store.get(k),
          put: async (k: string, v: any) => {
            store.set(k, v)
          },
          setAlarm: async (ts: number) => {
            alarmAt = ts
          },
          deleteAlarm: async () => {
            alarmAt = null
          },
        },
        getWebSockets: () => [],
      } as any,
      {} as any,
    )

    await room.webSocketClose(runnerSocket, 1006)
    expect(store.get("open")).toBe(false)
    expect(alarmAt).not.toBeNull()
  })
})
