/**
 * The timeline's grouping and formatting.
 *
 * These are the two places where a trace can look wrong without anything
 * failing: output attached to the wrong tool, and the answer computed from
 * narration. Both are pure functions, which is why they are tested and the
 * components are not.
 */

import { describe, expect, it } from "vitest"
import type { StoredTraceEvent } from "@shared/protocol"
import { answerOf, buildTimeline, compact, cost, describeTool, duration } from "../src/timeline"

function at(seq: number, event: StoredTraceEvent["kind"] extends never ? never : Omit<StoredTraceEvent, "seq" | "at">): StoredTraceEvent {
  return { ...event, seq, at: "2026-11-30 02:00:00" } as StoredTraceEvent
}

describe("buildTimeline", () => {
  it("pairs a tool output with the call before it", () => {
    const trace = [
      at(0, { kind: "tool", payload: { name: "shell", input: { command: "ls" }, status: "completed" } }),
      at(1, { kind: "tool_output", payload: { text: "a.txt" } }),
    ]

    const entries = buildTimeline(trace)
    expect(entries).toHaveLength(1)
    expect(entries[0]?.kind).toBe("tool")
    expect(entries[0]?.output).toBe("a.txt")
  })

  it("does not attach an output to a reasoning block", () => {
    const trace = [
      at(0, { kind: "reasoning", payload: { text: "thinking" } }),
      at(1, { kind: "tool_output", payload: { text: "orphan" } }),
    ]

    const entries = buildTimeline(trace)
    // Unpaired output becomes a note rather than being dropped: a batch split by
    // the runner can arrive without its call, and losing it silently would hide
    // the only record of what a tool returned.
    expect(entries.map((entry) => entry.kind)).toEqual(["reasoning", "note"])
    expect(entries[1]?.text).toBe("orphan")
  })

  it("keeps a failed tool's error visible", () => {
    const trace = [
      at(0, {
        kind: "tool",
        payload: { name: "shell", input: { command: "npm test" }, status: "error", error: "exit 1" },
      }),
      at(1, { kind: "tool_output", payload: { text: "", error: "exit 1" } }),
    ]

    const [entry] = buildTimeline(trace)
    expect(entry?.tool?.status).toBe("error")
    expect(entry?.outputError).toBe("exit 1")
  })

  it("orders steps between the text they produced", () => {
    const trace = [
      at(0, { kind: "step", payload: { agent: "build", model: "m" } }),
      at(1, { kind: "text", payload: { text: "hello" } }),
      at(2, { kind: "step", payload: { reason: "stop", cost: 0.01 } }),
    ]
    expect(buildTimeline(trace).map((entry) => entry.kind)).toEqual(["step", "text", "step"])
  })
})

describe("answerOf", () => {
  it("is the text after the last tool call", () => {
    const entries = buildTimeline([
      at(0, { kind: "text", payload: { text: "I will read the README." } }),
      at(1, { kind: "tool", payload: { name: "read", input: {}, status: "completed" } }),
      at(2, { kind: "text", payload: { text: "It patches bootloaders." } }),
    ])
    expect(answerOf(entries)).toBe("It patches bootloaders.")
  })

  it("is all the text when no tool was called", () => {
    const entries = buildTimeline([at(0, { kind: "text", payload: { text: "Direct answer." } })])
    expect(answerOf(entries)).toBe("Direct answer.")
  })

  it("is empty when the run only used tools", () => {
    const entries = buildTimeline([at(0, { kind: "tool", payload: { name: "shell", input: {}, status: "completed" } })])
    expect(answerOf(entries)).toBe("")
  })
})

describe("describeTool", () => {
  it("reads an MCP tool by server and name", () => {
    const view = describeTool("filesystem_read_multiple_files", { paths: ["a.c"] })
    expect(view.title).toBe("filesystem:read multiple files")
    expect(view.icon).toBe("≡")
  })

  it("shows the command for a shell call", () => {
    expect(describeTool("shell", { command: "npm test -- --watch=false" })).toMatchObject({ icon: "⌘", title: "Run", detail: "npm test -- --watch=false" })
  })

  it("flattens a multi-line argument onto one line", () => {
    const view = describeTool("shell", { command: "cd /tmp\n  && ls" })
    expect(view.detail).toBe("cd /tmp && ls")
  })

  it("truncates a long argument", () => {
    const view = describeTool("grep", { pattern: "x".repeat(300) })
    expect(view.detail?.endsWith("…")).toBe(true)
    expect(view.detail?.length).toBeLessThanOrEqual(100)
  })

  it("falls back to the bare name for an unknown tool", () => {
    expect(describeTool("something_new", {})).toEqual({ icon: "⚙", title: "something_new" })
  })
})

describe("formatting", () => {
  it("compacts tokens the same way the terminal log does", () => {
    expect(compact(999)).toBe("999")
    expect(compact(1_500)).toBe("1.5k")
    expect(compact(2_400_000)).toBe("2.4M")
  })

  it("says free rather than $0.0000 for a local model", () => {
    expect(cost(0)).toBe("free")
    expect(cost(null)).toBe("free")
    expect(cost(0.0042)).toBe("$0.0042")
    expect(cost(1.5)).toBe("$1.50")
  })

  it("reads a duration in the largest sensible unit", () => {
    expect(duration(null)).toBe("—")
    expect(duration(500)).toBe("500ms")
    expect(duration(15_400)).toBe("15.4s")
    expect(duration(95_000)).toBe("1m 35s")
  })
})
