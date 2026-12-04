/**
 * The live room: a run and the people watching it, in one Durable Object.
 *
 * Why this shape. A GitHub Actions runner has outbound network only — nothing can
 * dial into it — so "the browser connects to the run" is impossible in that
 * direction. Inverted, it works and needs no proxy trickery: the run opens a
 * WebSocket *out*, to this object, and the browser opens another. Cloudflare holds
 * both and forwards between them, which is what makes a run stream in real time
 * instead of being polled.
 *
 * One object per run, addressed by the run's trace key. That is the whole
 * partitioning: the run and its viewers share a room, two runs never do, and the
 * object is gone once nobody is connected.
 *
 * **Hibernation matters here.** A run can take twenty minutes and a watcher can
 * leave the tab open. `ctx.acceptWebSocket` puts both connections to sleep between
 * messages, so an idle room costs nothing in duration — which is the difference
 * between this being free and being a bill on the free plan's 13,000 GB-s a day.
 * A consequence is that in-memory state is lost when the object sleeps, so the
 * ring buffer a late viewer receives lives in storage, not in a field.
 */

import type { TraceEvent } from "../shared/protocol"

export interface Env {
  DB: D1Database
  ROOM: DurableObjectNamespace
  TRACE_SECRET: string
  SESSION_SECRET: string
}

/** What a socket is for. Kept in the attachment so it survives hibernation. */
type Role = "runner" | "viewer"

interface Player {
  role: Role
  /** The signed-in login, for a viewer. Empty for the runner. */
  login?: string
}

/**
 * A frame on the wire.
 *
 * One shape in both directions, distinguished by `t`, so the client parses one
 * thing. `seq` on an event lets a viewer that reconnects ask for what it missed
 * instead of starting over.
 */
export type Frame =
  | { t: "event"; seq: number; e: TraceEvent }
  | {
      t: "status"
      status: "running" | "succeeded" | "failed" | "cancelled"
      error?: string
      /** The text the run concluded with, so it is visible without reading the trace. */
      answer?: string
      /** Wall clock, measured by the runner, not by the Worker. */
      durationMs?: number
    }
  | { t: "viewers"; count: number }
  /** Viewer to runner. */
  | { t: "cancel" }
  | { t: "say"; text: string }

/** How many recent events a viewer that joins late is given before the live feed. */
const REPLAY_LIMIT = 300

export class Room implements DurableObject {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
  ) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (request.method === "POST" && url.pathname === "/cancel") {
      const from = url.searchParams.get("from") ?? undefined
      await this.ctx.storage.put("status", "cancelled")
      await this.ctx.storage.put("open", false)
      await this.ctx.storage.deleteAlarm()
      this.broadcast("runner", JSON.stringify({ t: "cancel", ...(from ? { from } : {}) }))
      this.broadcast("viewer", JSON.stringify({ t: "status", status: "cancelled" } satisfies Frame))
      return Response.json({ ok: true })
    }

    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      // A plain GET is the room's state, which is what a page uses to decide
      // whether a run is live before opening a socket.
      return this.state()
    }

    const role = url.searchParams.get("role") as Role | null
    if (role !== "runner" && role !== "viewer") return new Response("role required", { status: 400 })

    // The room is named by the trace key. The `runId` is the shortcut the
    // dashboard sends when it minted the run itself; when a comment started it,
    // the key is what the row can be found by.
    const traceKey = url.searchParams.get("key") ?? url.pathname.split("/").filter(Boolean).pop() ?? ""
    if (traceKey && !(await this.ctx.storage.get("traceKey"))) await this.ctx.storage.put("traceKey", traceKey)
    const runId = Number(url.searchParams.get("runId") ?? 0)
    if (runId && !(await this.ctx.storage.get("runId"))) await this.ctx.storage.put("runId", runId)

    // The Worker in front of this object has already authenticated the caller —
    // a signed URL for the runner, a session cookie for a viewer — and says so in
    // these headers. The object trusts them because it is only reachable through
    // that Worker.
    const login = request.headers.get("x-viewer-login") ?? undefined
    if (role === "viewer" && !login) return new Response("viewer required", { status: 401 })

    // One runner per room. A second connection is the same job reconnecting after
    // a network blip, and replacing the old one silently is better than refusing
    // the new one: the old socket is dead but may not know it yet.
    if (role === "runner") {
      for (const socket of this.ctx.getWebSockets("runner")) socket.close(4409, "replaced by a newer connection")
    }

    const pair = new WebSocketPair()
    const client = pair[0]
    const server = pair[1]

    // Accept, then tag: the attachment is what `webSocketMessage` sees after a
    // hibernation, when nothing in this instance's memory survives.
    this.ctx.acceptWebSocket(server, [role])
    server.serializeAttachment({ role, login } satisfies Player)

    await this.ctx.storage.put("open", true)
    if (role === "runner") {
      // A run that is reconnecting cancels the death check the previous socket
      // scheduled. Without this, a network blip would mark a healthy run failed.
      await this.ctx.storage.deleteAlarm()
      const currentStatus = await this.ctx.storage.get<string>("status")
      if (!currentStatus || currentStatus === "running") {
        await this.ctx.storage.put("status", "running")
      }
    }

    // A viewer joining a run already in progress gets the recent history first,
    // so the page is not blank until the next event arrives.
    if (role === "viewer") {
      const recent = (await this.ctx.storage.get<{ seq: number; e: TraceEvent }[]>("recent")) ?? []
      for (const entry of recent.slice(-REPLAY_LIMIT)) {
        server.send(JSON.stringify({ t: "event", seq: entry.seq, e: entry.e } satisfies Frame))
      }
      const status = await this.ctx.storage.get<"running" | "succeeded" | "failed" | "cancelled">("status")
      if (status) {
        // The last outcome, so a viewer who opens the page after the run ended
        // sees the same answer the live one did.
        const ended = await this.ctx.storage.get<{ error?: string; answer?: string; durationMs?: number }>("outcome")
        server.send(JSON.stringify({ t: "status", status, ...(ended ?? {}) } satisfies Frame))
      }
      this.broadcastViewers()
    }

    return new Response(null, { status: 101, webSocket: client })
  }

  private async state(): Promise<Response> {
    const recent = (await this.ctx.storage.get<{ seq: number; e: TraceEvent }[]>("recent")) ?? []
    return Response.json({
      open: (await this.ctx.storage.get<boolean>("open")) ?? false,
      status: (await this.ctx.storage.get<string>("status")) ?? null,
      lastSeq: recent.length ? Math.max(...recent.map((entry) => entry.seq)) : -1,
      viewers: this.ctx.getWebSockets("viewer").length,
      runnerConnected: this.ctx.getWebSockets("runner").length > 0,
    })
  }

  /**
   * One frame arrived.
   *
   * The work is small on purpose: forward, and for a runner frame append to the
   * ring buffer. Anything expensive here runs while the object is awake, and the
   * whole design rests on it sleeping most of the time.
   */
  async webSocketMessage(socket: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const player = socket.deserializeAttachment() as Player | null
    if (!player) return

    let frame: Frame
    try {
      frame = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)) as Frame
    } catch {
      return
    }

    if (player.role === "runner") {
      switch (frame.t) {
        case "event": {
          const currentStatus = await this.ctx.storage.get<string>("status")
          if (!currentStatus) await this.ctx.storage.put("status", "running")
          const recent = (await this.ctx.storage.get<{ seq: number; e: TraceEvent }[]>("recent")) ?? []
          recent.push({ seq: frame.seq, e: frame.e })
          // Bounded: past a few hundred events the ring is not what a late viewer
          // needs, the stored trace is. Keeping every one alive would grow the
          // object's storage with the size of the run.
          await this.ctx.storage.put("recent", recent.slice(-REPLAY_LIMIT))
          this.broadcast("viewer", JSON.stringify(frame))
          break
        }
        case "status": {
          await this.ctx.storage.put("status", frame.status)
          await this.ctx.storage.put("open", frame.status === "running")
          if (frame.status !== "running") {
            await this.ctx.storage.deleteAlarm()
            await this.ctx.storage.put("outcome", {
              ...(frame.error ? { error: frame.error } : {}),
              ...(frame.answer ? { answer: frame.answer } : {}),
              ...(frame.durationMs ? { durationMs: frame.durationMs } : {}),
            })
            await this.persist(frame.status, frame.error, frame.answer, frame.durationMs)
          }
          this.broadcast("viewer", JSON.stringify(frame))
          break
        }
        default:
          // A viewer frame from the runner side is a protocol violation, not
          // something to act on.
          break
      }
      return
    }

    // Viewer to runner: the only two things a person can do to a running job.
    // Forwarded as-is, because the runner decides what it can honour — the object
    // relay is not the place to know what a cancel means.
    if (frame.t === "cancel" || frame.t === "say") {
      this.broadcast("runner", JSON.stringify({ ...frame, from: player.login }))
    }
  }

  async webSocketClose(socket: WebSocket, code: number): Promise<void> {
    const player = socket.deserializeAttachment() as Player | null
    // Required by the hibernation API: the socket has to be closed here or it
    // lingers in the object's set. WebCrypto/Workers only allow 1000 or 3000-4999
    // in `close()`; passing 1001 or 1006 throws before cleanup runs.
    const safeCode = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000
    try {
      socket.close(safeCode, "closing")
    } catch {
      /* already closed */
    }

    if (player?.role === "runner" && this.ctx.getWebSockets("runner").length === 0) {
      await this.ctx.storage.put("open", false)
      const status = await this.ctx.storage.get<string>("status")
      if (status === "running") {
        // A job that is cancelled has its process killed, so the run never gets
        // to say how it ended. Waiting a minute distinguishes that from the
        // ordinary reconnect of a lost socket; the alarm below decides.
        await this.ctx.storage.setAlarm(Date.now() + 60_000)
      }
    }
    this.broadcastViewers()
  }

  /**
   * The runner never came back.
   *
   * Being precise matters here: a cancelled job is not a failed run, and saying
   * "failed" would be a lie a person then investigates. What is known is that the
   * process stopped without reporting, which is what gets recorded.
   */
  async alarm(): Promise<void> {
    if (this.ctx.getWebSockets("runner").length > 0) return
    const status = await this.ctx.storage.get<string>("status")
    if (status !== "running") return

    await this.ctx.storage.put("status", "cancelled")
    await this.ctx.storage.put("open", false)
    await this.persist("cancelled", "the run stopped without reporting an outcome")
    this.broadcast("viewer", JSON.stringify({ t: "status", status: "cancelled" } satisfies Frame))
  }

  /**
   * Write the outcome to the database.
   *
   * The Room rather than the ingest endpoint because this is the only place that
   * knows a run ended: the runner's last HTTP batch may have been sent before it
   * decided how it went.
   */
  private async persist(status: string, error?: string, answer?: string, durationMs?: number): Promise<void> {
    const runId = await this.ctx.storage.get<number>("runId")
    const traceKey = await this.ctx.storage.get<string>("traceKey")
    try {
      if (runId) {
        await this.env.DB.prepare(
          `UPDATE runs SET status = ?, error = COALESCE(?, error), answer = COALESCE(?, answer),
             duration_ms = COALESCE(?, duration_ms), finished_at = datetime('now')
           WHERE id = ?`,
        )
          .bind(status, error ?? null, answer ?? null, durationMs ?? null, runId)
          .run()
      } else if (traceKey) {
        await this.env.DB.prepare(
          `UPDATE runs SET status = ?, error = COALESCE(?, error), answer = COALESCE(?, answer),
             duration_ms = COALESCE(?, duration_ms), finished_at = datetime('now')
           WHERE trace_key = ?`,
        )
          .bind(status, error ?? null, answer ?? null, durationMs ?? null, traceKey)
          .run()
      }
    } catch (failure) {
      // The live view worked; losing the row is not worth dropping the socket for.
      console.error("could not persist the run outcome", failure)
    }
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    try {
      socket.close(1000, "socket error")
    } catch {
      /* already closed */
    }
    this.broadcastViewers()
  }

  private broadcast(role: Role, message: string): void {
    for (const socket of this.ctx.getWebSockets(role)) {
      try {
        socket.send(message)
      } catch {
        // A send to a closing socket throws; the close handler will tidy it up.
      }
    }
  }

  /** Tell the viewers how many people are watching, so the page can say so. */
  private broadcastViewers(): void {
    this.broadcast("viewer", JSON.stringify({ t: "viewers", count: this.ctx.getWebSockets("viewer").length } satisfies Frame))
  }
}
