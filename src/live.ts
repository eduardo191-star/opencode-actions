/**
 * The live link from a run to the dashboard.
 *
 * Direction is the whole design. A GitHub Actions runner has outbound network
 * only — nothing can dial into it — so the browser cannot connect to the run. The
 * run connects *out* to a Durable Object and the browser connects to the same
 * object, which is why this file opens a socket and listens instead of serving
 * anything.
 *
 * What that buys, beyond not polling:
 *
 *   - **Events as they happen.** A step's reasoning appears while the model is
 *     still producing it, which is the difference between watching a run and
 *     reading about it.
 *   - **Both directions.** The page can ask for a cancel and the run hears it,
 *     because the same socket carries frames back.
 *
 * What it must never do is break the run. Every failure here degrades to the
 * batched ingest path — a socket that cannot open is a run that streams slower,
 * not one that fails.
 */

import { createHmac } from "node:crypto"
import type { TraceEvent } from "./protocol.js"

export interface LiveOptions {
  /** Base URL of the dashboard. */
  url: string
  /** Shared with the Worker's `TRACE_SECRET`. */
  secret: string
  /** The room's name: the run's trace key. */
  traceKey: string
  /** Called when the page asks for something. */
  onSignal?: (signal: { t: "cancel" | "say"; text?: string }) => void
  /** How long to wait for the room to accept, in milliseconds. */
  connectTimeoutMs?: number
}

export interface LiveLink {
  /** Send one event. No-op until connected, and never throws. */
  send(seq: number, event: TraceEvent): void
  /** Announce the run's end, so viewers stop waiting. */
  finish(status: "succeeded" | "failed" | "cancelled", error?: string, answer?: string, durationMs?: number): void
  /** Close the socket. */
  close(): void
  /** Whether the socket is carrying frames right now. */
  connected(): boolean
}

const RECONNECT_DELAYS_MS = [1000, 3000, 10_000]

export function nullLink(): LiveLink {
  return { send: () => {}, finish: () => {}, close: () => {}, connected: () => false }
}

/**
 * Open the live link, or return a no-op one.
 *
 * Synchronous on purpose: the runner writes events from inside its stream handler
 * and cannot await a connection before the first one. The socket opens in the
 * background; anything sent before it is ready is dropped, and the ingest path
 * covers those events. Losing a second of the start is a fair price for the runner
 * never blocking on telemetry.
 */
export function openLiveLink(options: LiveOptions): LiveLink {
  const base = options.url.replace(/^http/, "ws").replace(/\/+$/, "")
  let socket: WebSocket | null = null
  let closing = false
  let attempt = 0
  let pendingStatus: { status: "succeeded" | "failed" | "cancelled"; error?: string; answer?: string; durationMs?: number } | null = null

  const ticket = async (): Promise<string | null> => {
    const timestamp = String(Date.now())
    const body = JSON.stringify({ traceKey: options.traceKey })
    const signature = createHmac("sha256", options.secret).update(`${timestamp}.${body}`).digest("hex")

    try {
      const response = await fetch(`${options.url.replace(/\/+$/, "")}/api/room/${options.traceKey}/ticket`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-trace-timestamp": timestamp, "x-trace-signature": signature },
        body,
        signal: AbortSignal.timeout(options.connectTimeoutMs ?? 5000),
      })
      if (!response.ok) return null
      const data = (await response.json()) as { url?: string }
      return data.url ?? null
    } catch {
      return null
    }
  }

  const connect = async () => {
    if (closing) return
    const path = await ticket()
    if (!path) return schedule()

    try {
      // Node's global WebSocket, present since 22: no dependency, and the same
      // implementation the browser uses.
      const ws = new WebSocket(`${base}${path}`) as unknown as WebSocket & {
        on: (event: string, handler: (...args: any[]) => void) => void
      }

      ws.addEventListener("open", () => {
        attempt = 0
        // The finish may have happened while reconnecting.
        if (pendingStatus) ws.send(JSON.stringify({ t: "status", ...pendingStatus }))
      })

      ws.addEventListener("message", (event: MessageEvent) => {
        try {
          const frame = JSON.parse(String(event.data)) as { t?: string; text?: string }
          if (frame.t === "cancel" || frame.t === "say") options.onSignal?.(frame as { t: "cancel" | "say"; text?: string })
        } catch {
          // A malformed frame from the room is not actionable.
        }
      })

      ws.addEventListener("close", () => {
        socket = null
        if (!closing) schedule()
      })

      ws.addEventListener("error", () => {
        // `close` follows, which is where the reconnect is scheduled.
      })

      socket = ws
    } catch {
      schedule()
    }
  }

  const schedule = () => {
    if (closing) return
    const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)]!
    attempt += 1
    // After the last delay it gives up: a room that has been unreachable for a
    // minute is not going to save this run's live view, and the batch sink is
    // already recording everything.
    if (attempt > RECONNECT_DELAYS_MS.length) return
    const timer = setTimeout(() => void connect(), delay)
    timer.unref?.()
  }

  void connect()

  return {
    send(seq, event) {
      if (!socket || socket.readyState !== 1) return
      try {
        socket.send(JSON.stringify({ t: "event", seq, e: event }))
      } catch {
        // A send on a closing socket throws; the close handler reconnects.
      }
    },
    finish(status, error, answer, durationMs) {
      pendingStatus = { status, ...(error ? { error } : {}), ...(answer ? { answer } : {}), ...(durationMs ? { durationMs } : {}) }
      if (!socket || socket.readyState !== 1) return
      try {
        socket.send(JSON.stringify({ t: "status", ...pendingStatus }))
      } catch {
        /* the batch sink still records the outcome */
      }
    },
    close() {
      closing = true
      try {
        socket?.close(1000, "run finished")
      } catch {
        /* already closed */
      }
      socket = null
    },
    connected: () => socket?.readyState === 1,
  }
}
