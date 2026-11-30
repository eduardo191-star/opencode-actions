/**
 * The translation from the CLI's events to the dashboard's.
 *
 * Tested against the shapes the real CLI emits, taken from
 * `packages/cli/src/run/noninteractive.ts`. The last time this kind of mapping was
 * assumed rather than checked, a step header read a field that was never set and
 * every run announced itself as the literal word "build".
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { toTrace, traceAdapter } from "../dist/trace-events.js"

test("a step header takes the agent and model from the snapshot", () => {
  const [event] = toTrace({
    type: "step_start",
    part: { snapshot: { agent: "build", model: { id: "free-pi/deepseek-v4.1-flash" } } },
  })
  assert.deepEqual(event, {
    kind: "step",
    payload: { agent: "build", model: "free-pi/deepseek-v4.1-flash" },
  })
})

test("a step finish carries tokens including the cache split", () => {
  const [event] = toTrace({
    type: "step_finish",
    part: { reason: "tool-calls", cost: 0.0123, tokens: { input: 100, output: 50, reasoning: 20, cache: { read: 30, write: 5 } } },
  })
  assert.equal(event?.kind, "step")
  const payload = event?.payload as { reason: string; cost: number; tokens: Record<string, number> }
  assert.equal(payload.reason, "tool-calls")
  assert.equal(payload.cost, 0.0123)
  assert.equal(payload.tokens.cacheRead, 30)
  assert.equal(payload.tokens.cacheWrite, 5)
})

test("a tool use becomes the call and its output, as two events", () => {
  const events = toTrace({
    type: "tool_use",
    part: {
      tool: "filesystem_read_text_file",
      state: { status: "completed", input: { path: "README.md" }, output: "hello" },
    },
  })

  assert.equal(events.length, 2)
  assert.deepEqual(events[0], {
    kind: "tool",
    payload: { name: "filesystem_read_text_file", input: { path: "README.md" }, status: "completed" },
  })
  assert.deepEqual(events[1], { kind: "tool_output", payload: { text: "hello" } })
})

test("a failed tool keeps the message instead of an output", () => {
  const events = toTrace({
    type: "tool_use",
    part: { tool: "shell", state: { status: "error", input: { command: "npm test" }, error: { message: "exit 1" } } },
  })

  assert.equal(events[0]?.kind, "tool")
  assert.equal((events[0]?.payload as { status: string }).status, "error")
  assert.deepEqual(events[1], { kind: "tool_output", payload: { text: "", error: "exit 1" } })
})

test("a tool with no output stores only the call", () => {
  const events = toTrace({ type: "tool_use", part: { tool: "shell", state: { status: "completed", input: {}, output: "  " } } })
  assert.equal(events.length, 1)
})

test("a very large output is cut, and says how much was removed", () => {
  const big = "x".repeat(50_000)
  const events = toTrace({ type: "tool_use", part: { tool: "shell", state: { status: "completed", input: {}, output: big } } })
  const payload = events[1]?.payload as { text: string; truncated?: number }
  // 8,000 for an output: the page folds it anyway, and storing 50 KB per tool is
  // how a free database fills up.
  assert.equal(payload.text.length, 8_000)
  assert.equal(payload.truncated, 42_000)
})

test("reasoning is kept, because it is the only record of why a tool was called", () => {
  const [event] = toTrace({ type: "reasoning", part: { text: "checking the tree first" } })
  assert.deepEqual(event, { kind: "reasoning", payload: { text: "checking the tree first" } })
})

test("blank text is not an event", () => {
  assert.deepEqual(toTrace({ type: "text", part: { text: "   " } }), [])
  assert.deepEqual(toTrace({ type: "reasoning", part: { text: "" } }), [])
})

test("a background wait is summarised once, without repeating a job", () => {
  const [event] = toTrace({
    type: "background_wait",
    jobs: [
      { kind: "subagent", title: "explore" },
      { kind: "subagent", title: "explore" },
      { kind: "automation", title: "watch" },
    ],
  })
  assert.equal(event?.kind, "note")
  const text = (event?.payload as { text: string }).text
  assert.match(text, /waiting for 2 background jobs/)
  assert.equal(text.split("\n").filter((line) => line === "subagent: explore").length, 1)
})

test("an error event carries the message", () => {
  const [event] = toTrace({ type: "error", error: { message: "the provider timed out" } })
  assert.deepEqual(event, { kind: "error", payload: { message: "the provider timed out" } })
})

test("unknown events are ignored rather than stored raw", () => {
  // A future CLI event should not become a blob in the trace: the page renders a
  // vocabulary, and a dump is what made the old log unreadable.
  assert.deepEqual(toTrace({ type: "session.something.new", data: { a: 1 } }), [])
})

test("the adapter writes every converted event in order", () => {
  const written: string[] = []
  const emit = traceAdapter((event) => written.push(event.kind))

  emit({ type: "step_start", part: { snapshot: { agent: "build" } } })
  emit({ type: "text", part: { text: "hello" } })
  emit({ type: "tool_use", part: { tool: "shell", state: { status: "completed", input: {}, output: "ok" } } })

  assert.deepEqual(written, ["step", "text", "tool", "tool_output"])
})
