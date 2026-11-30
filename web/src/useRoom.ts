/**
 * The browser's end of the live room.
 *
 * A hook rather than a global: a page opens one room while it is mounted and
 * closes it when it leaves, so a background tab is not holding a socket open
 * forever. The room itself has no history worth keeping beyond the page.
 *
 * Reconnecting is deliberately simple — a few attempts with a growing delay — and
 * gives up rather than looping. If the socket cannot be re-established, the page
 * falls back to its query, which is still polling: the live view is an improvement
 * on that path, not the only path.
 */

import { useEffect, useRef, useState } from "react"
import type { TraceEvent } from "@shared/protocol"

export interface LiveFrame {
  t: "event" | "status" | "viewers"
  seq?: number
  e?: TraceEvent
  status?: "running" | "succeeded" | "failed" | "cancelled"
  error?: string
  answer?: string
  durationMs?: number
  count?: number
}

export interface LiveState {
  connected: boolean
  viewers: number
  /** The room's own report, which can be ahead of the polled run row. */
  status: string | null
}

export function useRoom(traceKey: string | undefined, onFrame: (frame: LiveFrame) => void): LiveState {
  const [state, setState] = useState<LiveState>({ connected: false, viewers: 0, status: null })
  // The callback is recreated on each render; keeping it in a ref means the
  // socket is not torn down and rebuilt every time.
  const handler = useRef(onFrame)
  handler.current = onFrame

  useEffect(() => {
    if (!traceKey) return
    let closed = false
    let socket: WebSocket | null = null
    let attempt = 0
    let timer: ReturnType<typeof setTimeout> | undefined

    const connect = () => {
      if (closed) return
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:"
      const ws = new WebSocket(`${protocol}//${window.location.host}/api/room/${traceKey}?role=viewer`)

      ws.addEventListener("open", () => {
        attempt = 0
        setState((previous) => ({ ...previous, connected: true }))
      })

      ws.addEventListener("message", (event) => {
        try {
          const frame = JSON.parse(String(event.data)) as LiveFrame
          if (frame.t === "viewers") setState((previous) => ({ ...previous, viewers: frame.count ?? 0 }))
          if (frame.t === "status" && frame.status) setState((previous) => ({ ...previous, status: frame.status ?? null }))
          handler.current(frame)
        } catch {
          /* a malformed frame is not worth failing the page over */
        }
      })

      ws.addEventListener("close", () => {
        socket = null
        setState((previous) => ({ ...previous, connected: false }))
        if (closed) return
        // Five attempts, then the polling query is the only source.
        if (attempt >= 5) return
        attempt += 1
        timer = setTimeout(connect, Math.min(1000 * 2 ** attempt, 15_000))
      })

      ws.addEventListener("error", () => ws.close())

      socket = ws
    }

    connect()

    return () => {
      closed = true
      if (timer) clearTimeout(timer)
      socket?.close(1000, "page closed")
    }
  }, [traceKey])

  return state
}
