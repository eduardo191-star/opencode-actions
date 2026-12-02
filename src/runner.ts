import { spawn } from "node:child_process"
import { mkdir, writeFile, readFile, appendFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { unattendedEnv, workRoot } from "./paths.js"
import { installGitGuard } from "./git-guard.js"
import type { TraceEvent } from "./protocol.js"

export interface RunOptions {
  /** Prompt sent to the agent. */
  message: string
  /** Working directory. */
  cwd: string
  /** OpenCode config object, serialized into OPENCODE_CONFIG_CONTENT. */
  config?: Record<string, unknown>
  /** Model id, "provider/model#variant". */
  model?: string
  /** Agent name (build, plan, reviewer...). */
  agent?: string
  /** Approve permissions that are not explicitly denied. */
  auto?: boolean
  /** Files attached to the message. */
  files?: string[]
  /** Environment additions (secrets expanded by the caller). */
  env?: Record<string, string>
  /** Stream the transcript to the log. */
  live?: boolean
  /** Session id to continue. */
  session?: string
  /** Abort signal. */
  signal?: AbortSignal
  /** Executable (defaults to `opencode`). */
  executable?: string
  /** Extra CLI arguments appended after `run`. */
  extraArgs?: string[]
  /** Ask for reasoning blocks in the stream. On by default; the log shows them. */
  thinking?: boolean
  /** Called with each event as it is parsed, before it is formatted. */
  observe?: (event: Record<string, unknown>) => void
}

export interface RunResult {
  ok: boolean
  exitCode: number
  /** Final assistant text (concatenated). */
  text: string
  /**
   * The part of `text` that answers the request.
   *
   * Text before a tool call is the model narrating what it is about to do
   * ("I'll start by reading the README"). That belongs in the log and is wrong
   * in a reply, where it reads as the bot talking to itself before answering.
   * This is everything after the last tool call, or `text` when no tool was used.
   */
  answer: string
  /** Every text chunk in order. */
  chunks: string[]
  /** Tool calls in order. */
  tools: { name: string; input: unknown; status: "completed" | "error"; output?: string; error?: string }[]
  cost: number
  /** The model that actually answered, when the stream named it. */
  model?: string
  tokens: { input?: number; output?: number; reasoning?: number; cacheRead?: number; cacheWrite?: number }
  sessionID?: string
  error?: string
  durationMs: number
  /** Raw NDJSON lines, kept for debugging. */
  events: unknown[]
  /** Parsed JSON the agent wrote to $OPENCODE_RESULT_FILE. */
  resultJson?: unknown
}

// ------------------------------------------------------------------ rendering

export const ANSI = {
  reset: "\x1b[0m",
  dim: "\x1b[90m",
  bold: "\x1b[1m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  magenta: "\x1b[35m",
  blue: "\x1b[34m",
}

// Colour is for a terminal, and GitHub's log viewer renders ANSI colours in the
// browser. The action normally runs in `github` mode, so colour is kept there
// too; only an explicit NO_COLOR wins.
let useColor = process.env.NO_COLOR === undefined && process.env.TERM !== "dumb"
const c = (code: string, text: string) => (useColor ? `${code}${text}${ANSI.reset}` : text)

export type RenderMode = "github" | "plain" | "none"

export interface Renderer {
  onEvent(event: Record<string, any>): void
  toolLine(icon: string, title: string, detail?: string): void
  /** What the tool returned, indented under its line. */
  toolOutput(text: string): void
  /** A failure that should surface above the log, not only inline. */
  error(message: string): void
  /** The diff an editing tool produced, rendered as one. */
  toolDiff(diff: string): void
  /** A reasoning paragraph, dimmed like the TUI's thinking block. */
  thinking(text: string): void
  /** Assistant prose, as it streams. */
  text(chunk: string): void
  note(text: string): void
  banner(lines: string[]): void
  /** Open a foldable section, named for what is inside it. */
  openGroup(title: string): void
  closeGroup(): void
  step(detail: string): void
  summary(info: {
    model?: string
    cost: number
    tokens: Record<string, number>
    durationMs: number
    tools: number
    reasoning?: number
  }): void
  close(): void
}

/**
 * A log that reads like the TUI.
 *
 * The point is diagnosis: when a run produces nothing useful, the question is
 * always which tool returned what. A log that prints "Read foo.ts" and hides the
 * file contents cannot answer that, so every tool line is followed by its output
 * and every reasoning block is kept.
 *
 * GitHub's own workflow commands drive the structure: `::group::` folds a step
 * so a long run collapses to a list of steps, and `::notice::`/`::warning::`
 * surface a line in the run summary. Colour is kept because the Actions log
 * viewer renders it; the prefixes and gutters still make the log readable when
 * a plain text dump strips it.
 */
export function createRenderer(
  mode: RenderMode = "github",
  out: NodeJS.WritableStream = process.stdout,
  /**
   * Called with every event as it is parsed, before it is formatted.
   *
   * This is how the dashboard gets structured data: the alternative is parsing
   * the rendered log back into events, which breaks the moment a message changes
   * wording. The renderer keeps its job (make it readable) and this keeps its own
   * (make it queryable).
   */
  observe?: (event: Record<string, unknown>) => void,
): Renderer {
  const write = (line: string) => {
    if (mode === "none") return
    endStream()
    out.write(line + "\n")
  }
  // Streaming output (assistant text and reasoning) arrives in chunks that do
  // not respect line boundaries. `stream` writes without appending a newline and
  // `write` closes whatever line is still open, so a chunk never ends a sentence
  // with a stray break.
  const stream = (text: string) => {
    if (mode === "none") return
    out.write(text)
    streamOpen = !text.endsWith("\n")
  }
  const endStream = () => {
    if (!streamOpen || mode === "none") return
    out.write("\n")
    streamOpen = false
  }
  let streamOpen = false
  let started = Date.now()
  let outputLines = 0
  let tools = 0
  let stepCount = 0
  /** Whether the current reasoning block already printed its marker. */
  let reasoningOpen = false
  /** Whether an answer block already printed its marker. */
  let answerOpen = false

  // Decide from the mode, not only from the caller's terminal: a GitHub step has
  // no tty but its log viewer does render ANSI. NO_COLOR is still authoritative.
  const previousColor = useColor
  if (mode === "github" && process.env.NO_COLOR === undefined) useColor = true

  // Groups are per step (`openGroup` in `step_start`), so a long run collapses
  // to the list of steps. The banner stays outside any group.

  return {
    onEvent(event) {
      if (!observe) return
      try {
        observe(event)
      } catch {
        // Observability must never be able to fail a run.
      }
    },
    openGroup(title) {
      if (mode === "none") return
      reasoningOpen = false
      answerOpen = false
      // No `::group::`: a fold per step means one click per step to read the
      // log, and on a phone that is the whole interaction. The header is printed
      // in the open, so a long run stays scannable by scrolling.
      write("")
      write(c(ANSI.cyan, `▸ ${title}`))
    },
    closeGroup() {
      // Groups are never opened, so there is nothing to close. Kept so the
      // callers do not need to know which mode they are in.
    },
    banner(lines) {
      for (const line of lines) write(c(ANSI.cyan, line))
    },
    toolLine(icon, title, detail) {
      tools += 1
      reasoningOpen = false
      answerOpen = false
      // The running count is what makes a long log navigable: "this is tool 31"
      // says whether the run is stuck or merely thorough.
      const suffix = detail ? c(ANSI.dim, ` (${detail})`) : ""
      write(c(ANSI.dim, String(tools).padStart(2, " ")) + " " + `${c(ANSI.magenta, icon)} ${c(ANSI.bold, title)}${suffix}`)
      outputLines = 0
    },
    toolDiff(diff) {
      const lines = diff.replace(/\n+$/, "").split("\n")
      // Bounded like the output: a whole-file rewrite is still one line per line
      // of the file, and the log is read on a phone.
      const max = 60
      const shown = lines.length <= max ? lines : [...lines.slice(0, 30), `… ${lines.length - max} more lines …`, ...lines.slice(-29)]
      for (const line of shown) {
        const colour = line.startsWith("+") ? ANSI.green : line.startsWith("-") ? ANSI.red : line.startsWith("@@") ? ANSI.cyan : ANSI.dim
        write(c(colour, `   ${line}`))
      }
      outputLines += shown.length
    },
    toolOutput(text) {
      const body = text.trimEnd()
      if (!body) return
      answerOpen = false
      // Bounded: a `grep` across a monorepo can return megabytes, and pasted into
      // a log it buries the line above it. The first and last parts are kept
      // because a failure is usually at one end. JSON is summarised first: a tool
      // that returns a 200-line directory tree is not more informative for it.
      const lines = (body.length > 400 ? summarizeJson(body) : null) ?? body.split("\n")
      const max = 24
      const shown =
        lines.length <= max
          ? lines
          : [
              ...lines.slice(0, 14),
              c(ANSI.dim, `… ${lines.length - max} of ${lines.length} lines hidden`),
              ...lines.slice(-9),
            ]
      for (const line of shown) write(c(ANSI.dim, `   │ ${line}`))
      outputLines = shown.length
    },
    thinking(text) {
      const block = text.replace(/\r\n/g, "\n")
      if (!block) return
      answerOpen = false
      // Reasoning is written as it arrives, with a gutter on every line and a
      // blue marker only at the start of the block. The gutter is what keeps it
      // distinguishable from the answer even when the viewer drops the colour.
      const segments = block.split("\n")
      for (let index = 0; index < segments.length; index += 1) {
        const segment = segments[index] ?? ""
        if (index > 0) stream("\n")
        if (!segment) continue
        if (index === 0) {
          if (!reasoningOpen) stream(c(ANSI.blue, "   💭 "))
        } else {
          stream(c(ANSI.blue, "      "))
        }
        stream(c(ANSI.dim, segment))
        reasoningOpen = true
      }
      if (block.endsWith("\n")) reasoningOpen = false
    },
    text(chunk) {
      if (!chunk) return
      reasoningOpen = false
      // Assistant prose is the answer, so it is printed as it arrives rather than
      // buffered: a long answer that only appears at the end reads as a hang.
      // A green bullet marks the start of each answer block; the text itself is
      // left undecorated so it stands apart from dimmed reasoning and tools.
      if (!answerOpen) {
        stream(c(ANSI.green, "● "))
        answerOpen = true
      }
      stream(chunk.trimEnd())
    },
    note(text) {
      reasoningOpen = false
      answerOpen = false
      write(c(ANSI.dim, text))
    },
    error(message) {
      reasoningOpen = false
      answerOpen = false
      const line = String(message ?? "").replace(/\s*\n\s*/g, " ").trim() || "run failed"
      // `::error::` is what makes the run summary show the reason instead of a
      // bare red X.
      if (mode === "github") write(`::error::${line.slice(0, 1000)}`)
      else write(c(ANSI.red, `✗ ${line}`))
    },
    step(detail) {
      write("")
      write(c(ANSI.dim, `── ${detail}`))
      started = Date.now()
    },
    summary({ model, cost, tokens, durationMs, tools, reasoning }) {
      const seconds = durationMs / 1000
      const out = tokens.output ?? 0
      // Throughput is tokens per second of wall time, which is what a reader
      // comparing models actually wants; cost per run answers the other question.
      const rate = seconds > 0 && out > 0 ? `${(out / seconds).toFixed(1)} tok/s` : null
      const parts = [
        model ? `model ${model}` : null,
        `$${cost.toFixed(4)}`,
        tokens.input !== undefined ? `${fmt(tokens.input)} in` : null,
        out ? `${fmt(out)} out` : null,
        reasoning ? `${fmt(reasoning)} reasoning` : null,
        tokens.cacheRead ? `${fmt(tokens.cacheRead)} cached` : null,
        rate,
        `${tools} tool${tools === 1 ? "" : "s"}`,
        `${seconds.toFixed(1)}s`,
      ].filter(Boolean)
      write("")
      write(c(ANSI.green, "✓ ") + c(ANSI.dim, parts.join(" · ")))
    },
    close() {
      this.closeGroup()
      endStream()
      useColor = previousColor
    },
  }
}

function fmt(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.round(value))
}

/** Map an OpenCode tool name to a compact TUI-style line. */
export function describeTool(name: string, input: Record<string, unknown>): { icon: string; title: string; detail?: string } {
  const pick = (...keys: string[]) => {
    for (const key of keys) {
      const value = input[key]
      if (typeof value === "string" && value.trim()) return value
    }
    return undefined
  }
  // MCP tools arrive as `<server>_<tool>`, which is also how the permission
  // ruleset names them. Printing the raw JSON of their arguments made the log
  // unreadable the moment an MCP server was actually used.
  // A named server, not just the shape: `something_new` matches the pattern and
  // is not an MCP tool, and rendering it as `something:new` is a confident lie in
  // the log someone reads to find out what broke.
  const mcp = name.match(/^([a-z]+)_([a-z_]+)$/i)
  const knownServer = mcp ? (mcp[1] ?? "").toLowerCase() : ""
  if (mcp && ["github", "filesystem", "thinking", "memory"].includes(knownServer)) {
    const server = mcp[1] ?? ""
    const tool = mcp[2] ?? ""
    const icon = server === "github" ? "⌥" : server === "filesystem" ? "≡" : server === "thinking" ? "💭" : server === "memory" ? "◇" : "⚙"
    const detail =
      pick("path", "filePath", "pattern", "query", "url", "command", "name", "title", "id") ??
      (Object.keys(input).length ? Object.values(input).find((v) => typeof v === "string") as string | undefined : undefined)
    return { icon, title: `${server}:${tool.replaceAll("_", " ")}`, detail: detail ? truncate(detail, 110) : undefined }
  }

  switch (name) {
    case "bash":
    case "shell":
      return { icon: "⌘", title: "Run", detail: truncate(pick("command", "cmd") ?? "", 140) }
    case "read":
    case "view":
      return { icon: "→", title: "Read", detail: truncate(pick("filePath", "path", "file") ?? "", 120) }
    case "write":
      return { icon: "✎", title: "Write", detail: truncate(pick("filePath", "path", "file") ?? "", 120) }
    case "edit":
    case "patch":
      return { icon: "✎", title: "Edit", detail: truncate(pick("filePath", "path", "file") ?? "", 120) }
    case "glob":
      return { icon: "✱", title: "Glob", detail: truncate(pick("pattern") ?? "", 120) }
    case "grep":
      return { icon: "✱", title: "Grep", detail: truncate(pick("pattern") ?? "", 120) }
    case "list":
      return { icon: "≡", title: "List", detail: truncate(pick("path") ?? ".", 120) }
    case "webfetch":
    case "fetch":
      return { icon: "↗", title: "Fetch", detail: truncate(pick("url") ?? "", 140) }
    case "websearch":
    case "search":
      return { icon: "↗", title: "Search", detail: truncate(pick("query") ?? "", 140) }
    case "task":
    case "agent":
      return { icon: "⚙", title: "Agent", detail: truncate(pick("description", "prompt") ?? "", 140) }
    case "todowrite":
    case "todoread":
      return { icon: "▸", title: "Todo" }
    default:
      return {
        icon: "●",
        title: name,
        detail: Object.keys(input).length ? truncate(JSON.stringify(input), 120) : undefined,
      }
  }
}

function truncate(text: string, max: number) {
  const single = text.replace(/\s+/g, " ").trim()
  return single.length > max ? single.slice(0, max - 1) + "…" : single
}

/**
 * Turn a large JSON tool result into lines a person can scan.
 *
 * The MCP filesystem tools return trees as nested `{name, type, children}`
 * objects; printed as JSON that is a page of braces for a five-line directory.
 * Flattening it to paths keeps the same information and reads like `find`.
 */
export function summarizeJson(text: string): string[] | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (Array.isArray(value) && value.some((item) => item && typeof item === "object" && "children" in item)) {
    const tree = flattenTree(value)
    if (tree.length) return tree
  }
  if (Array.isArray(value)) {
    const head = value.slice(0, 12).map((item) => truncate(JSON.stringify(item) ?? "null", 180))
    return value.length > 12 ? [...head, `… ${value.length - 12} more items`] : head
  }
  if (value && typeof value === "object") {
    const lines = Object.entries(value as Record<string, unknown>)
      .slice(0, 24)
      .map(([key, item]) => {
        const rendered =
          item === null
            ? "null"
            : Array.isArray(item)
              ? `[${item.length} items]`
              : typeof item === "object"
                ? "{…}"
                : JSON.stringify(item)
        return `${key}: ${truncate(String(rendered), 160)}`
      })
    return lines
  }
  return null
}

function flattenTree(nodes: unknown, prefix = "", out: string[] = []): string[] {
  if (!Array.isArray(nodes)) return out
  for (const raw of nodes) {
    if (!raw || typeof raw !== "object") continue
    const node = raw as Record<string, unknown>
    const name = typeof node.name === "string" ? node.name : ""
    if (!name) continue
    const directory = node.type === "directory"
    out.push(`${prefix}${name}${directory ? "/" : ""}`)
    if (directory && Array.isArray(node.children) && out.length < 400) {
      flattenTree(node.children, `${prefix}${name}/`, out)
    }
  }
  return out
}

// --------------------------------------------------------------------- runner

export async function runOpencode(options: RunOptions): Promise<RunResult> {
  const started = Date.now()
  const env: Record<string, string> = { ...(process.env as Record<string, string>), ...(options.env ?? {}) }

  // Keep the run quiet, reproducible and unable to wait on a terminal.
  Object.assign(env, unattendedEnv())
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(options.config ?? {})

  // The agent commits and pushes its own work, so git has to know which branch
  // is allowed. The guard is only on the child's PATH: the bot's own git calls
  // still see every branch.
  if (env.OPENCODE_WORK_BRANCH) {
    const guard = await installGitGuard(join(env.RUNNER_TEMP || tmpdir(), "opencode-git-guard"), env.OPENCODE_WORK_BRANCH)
    if (guard) env.PATH = `${guard}:${env.PATH ?? ""}`
  }

  const args = ["run", "--format", "json"]
  // `--thinking` is what makes the reasoning blocks appear in the stream at all;
  // without it OpenCode omits them and the log looks like the agent did nothing
  // between two tool calls.
  if (options.thinking !== false) args.push("--thinking")
  if (options.model) args.push("--model", options.model)
  if (options.agent) args.push("--agent", options.agent)
  if (options.auto) args.push("--auto")
  if (options.session) args.push("--session", options.session)
  for (const file of options.files ?? []) args.push("--file", file)
  args.push("--", options.message)
  args.push(...(options.extraArgs ?? []))

  const executable = options.executable ?? env.OPENCODE_BIN ?? "opencode2"
  // The renderer writes to stderr, not stdout. The action captures stdout to
  // read the run's machine-readable result (`OUTPUT=$(node ...)`), so anything
  // written there is swallowed; stderr is the only channel that reaches the log.
  // It also means a consumer piping stdout still gets clean JSON.
  const renderer = options.live
    ? createRenderer((env.OPENCODE_LOG_STYLE as RenderMode) ?? "github", process.stderr)
    : null

  let reasoning = ""
  const result: RunResult = {
    ok: false,
    exitCode: -1,
    text: "",
    answer: "",
    chunks: [],
    tools: [],
    cost: 0,
    tokens: {},
    durationMs: 0,
    events: [],
  }

  return await new Promise<RunResult>((resolve) => {
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      signal: options.signal,
    })

    let buffer = ""
    let answerBuffer = ""
    let answerStarted = false
    let stepIndex = 0
    const handle = (event: Record<string, any>) => {
      result.events.push(event)
      if (event.sessionID) result.sessionID = event.sessionID
      const part = event.part

      switch (event.type) {
        case "step_start": {
          // `session.step.started` carries `{ snapshot }`, which is where the
          // model for this step lives. Earlier versions read `part.model`, which
          // is never set, so the reported model was always the requested one.
          const snapshot = part?.snapshot ?? {}
          const model = snapshot?.model?.id ?? snapshot?.model?.modelID ?? options.model
          result.model = model ?? result.model
          stepIndex += 1
          // A step is the unit a reader navigates by. The header is printed in
          // the open; only the step number belongs in it, because the banner
          // already names the agent and the model once.
          renderer?.closeGroup()
          renderer?.openGroup(`step ${stepIndex}`)
          break
        }
        case "text": {
          const chunk = part?.text ?? ""
          if (chunk) {
            result.text += chunk
            result.chunks.push(chunk)
            // Text that arrives *after* the last tool call is the answer. Text
            // between tool calls is a plan being narrated -- "I'll start by
            // reading the README" -- and posting it alongside the answer is what
            // made a reply open with the model talking to itself.
            if (result.tools.length > 0) answerBuffer += chunk
            renderer?.text(chunk)
          }
          break
        }
        case "reasoning": {
          // Reasoning never reaches the final answer, but it is the only place
          // that says *why* a tool was called. Kept in the log, dimmed.
          const chunk = part?.text ?? ""
          if (!chunk) break
          reasoning += chunk
          renderer?.thinking(chunk)
          break
        }
        case "tool_use": {
          const name = part?.tool ?? "tool"
          const state = part?.state ?? {}
          const input = (state.input ?? {}) as Record<string, unknown>
          // `edit`, `write` and `patch` put the change itself in
          // `state.metadata.diff` — it is the only record of what the tool did to
          // the file, and the confirmation string in `state.output` says nothing a
          // person can read. Without it the log shows "Edit README.md" and the
          // reader has to guess what changed.
          const metadata = (state.metadata ?? {}) as Record<string, unknown>
          const diff = typeof metadata.diff === "string" && metadata.diff.trim() ? metadata.diff : undefined
          const entry = {
            name,
            input,
            status: (state.status === "error" ? "error" : "completed") as "completed" | "error",
            output: typeof state.output === "string" ? state.output : undefined,
            error: typeof state.error === "string" ? state.error : undefined,
            diff,
          }
          result.tools.push(entry)
          // A tool call means anything said before it was commentary, so the
          // answer restarts from here.
          answerBuffer = ""
          answerStarted = true
          if (renderer) {
            const view = describeTool(name, input)
            renderer.toolLine(view.icon, view.title, view.detail)
            // The result is the reason to read the log at all: a failing test, a
            // rejected permission and an empty grep all look identical without it.
            if (entry.status === "error" && entry.error) renderer.toolOutput(`error: ${entry.error}`)
            else if (entry.output) renderer.toolOutput(entry.output)
            // The diff is the change, shown after the confirmation: a person
            // reading the log wants to see what was written, not that something
            // was written.
            if (entry.diff) renderer.toolDiff(entry.diff)
          }
          break
        }
        case "step_finish": {
          const cost = Number(part?.cost ?? 0)
          result.cost += cost
          const tokens = part?.tokens ?? {}
          result.tokens.input = (result.tokens.input ?? 0) + Number(tokens.input ?? 0)
          result.tokens.output = (result.tokens.output ?? 0) + Number(tokens.output ?? 0)
          result.tokens.reasoning = (result.tokens.reasoning ?? 0) + Number(tokens.reasoning ?? 0)
          // Cache reads are the difference between a cheap step and an expensive
          // one on the same prompt, so they are counted rather than dropped.
          result.tokens.cacheRead = (result.tokens.cacheRead ?? 0) + Number(tokens.cache?.read ?? 0)
          result.tokens.cacheWrite = (result.tokens.cacheWrite ?? 0) + Number(tokens.cache?.write ?? 0)
          // One line per step, so a stalled run shows which step stopped. The
          // group closes first: the receipt belongs outside the fold, where it
          // stays visible when the step is collapsed.
          renderer?.closeGroup()
          if (renderer) {
            const parts = [`${fmt(Number(tokens.input ?? 0))} in`, `${fmt(Number(tokens.output ?? 0))} out`]
            if (Number(tokens.reasoning ?? 0) > 0) parts.push(`${fmt(Number(tokens.reasoning ?? 0))} reasoning`)
            if (Number(tokens.cache?.read ?? 0) > 0) parts.push(`${fmt(Number(tokens.cache.read))} cached`)
            renderer.note(`└ step ${stepIndex || "?"} · ${parts.join(" / ")} · $${cost.toFixed(4)}`)
          }
          break
        }
        case "background_wait": {
          // Subagents and automation run in the background. Without this line a
          // run that spends minutes in a child session looks frozen.
          const jobs = (event.jobs ?? []) as { title?: string; kind?: string }[]
          if (jobs.length) {
            renderer?.note(c(ANSI.dim, `⏳ waiting for ${jobs.length} background job${jobs.length === 1 ? "" : "s"}`))
            for (const job of jobs.slice(0, 5)) renderer?.note(c(ANSI.dim, `   · ${job.kind ?? "job"}: ${job.title ?? ""}`))
          }
          break
        }
        case "retry": {
          renderer?.note(c(ANSI.yellow, `! retrying (attempt ${event.attempt}): ${event.error?.message ?? ""}`))
          break
        }
        case "error": {
          result.error = event.error?.message ?? "unknown error"
          renderer?.error(`Error: ${result.error}`)
          break
        }
        default:
          break
      }
    }

    child.stdout.on("data", (data: Buffer) => {
      buffer += data.toString("utf8")
      const lines = buffer.split("\n")
      buffer = lines.pop() ?? ""
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          handle(JSON.parse(trimmed))
        } catch {
          // Non-JSON noise on stdout (rare) goes to the renderer as a note.
          renderer?.note(trimmed)
        }
      }
    })

    let stderr = ""
    child.stderr.on("data", (data: Buffer) => {
      stderr += data.toString("utf8")
      if (options.live) process.stderr.write(data)
    })

    child.on("error", (error) => {
      result.error = error.message
      result.exitCode = -1
      result.durationMs = Date.now() - started
      renderer?.error(`✗ could not start ${executable}: ${error.message}`)
      renderer?.close()
      resolve(result)
    })

    child.on("close", (code) => {
      if (buffer.trim()) {
        try {
          handle(JSON.parse(buffer.trim()))
        } catch {
          /* ignore trailing partial line */
        }
      }
      result.exitCode = code ?? -1
      // Fall back to everything when the model answered without a tool call: a
      // short question can be answered directly, and then all of `text` is it.
      result.answer = answerBuffer.trim() || (answerStarted ? "" : result.text.trim())
      result.ok = code === 0 && !result.error
      if (!result.ok && !result.error) result.error = stderr.trim().split("\n").slice(-5).join("\n")
      if (!result.ok && renderer) {
        // The reason a run failed is the whole value of the log at that moment.
        renderer.error(`✗ exit ${result.exitCode}${result.error ? `: ${result.error.split("\n")[0]}` : ""}`)
      }
      result.durationMs = Date.now() - started
      renderer?.summary({
        // The stream reports the model that actually answered, which is not
        // always the one requested — a provider alias resolves to something else.
        model: result.model ?? options.model,
        cost: result.cost,
        tokens: result.tokens as Record<string, number>,
        durationMs: result.durationMs,
        tools: result.tools.length,
        reasoning: reasoning.length,
      })
      renderer?.close()
      resolve(result)
    })
  })
}

// ------------------------------------------------------------- config staging

/** Write hidden instruction files the agent should read, without polluting the diff. */
export async function stageInstructions(cwd: string, files: Record<string, string>): Promise<string[]> {
  const written: string[] = []
  for (const [name, content] of Object.entries(files)) {
    const target = join(cwd, name)
    await mkdir(join(target, ".."), { recursive: true })
    await writeFile(target, content, "utf8")
    written.push(name)
  }
  return written
}

export interface AgentArtifacts {
  /** Machine-readable result the agent must write. */
  resultPath: string
  /** Human-readable transcript for the PR comment. */
  transcriptPath: string
}

/**
 * Give the agent a scratch directory and a strict output contract: it must
 * write JSON to `resultPath`. This is how the bot turns free-form agent work
 * into structured review comments, issue replies and commit messages.
 */
export async function prepareArtifacts(): Promise<AgentArtifacts> {
  const dir = join(workRoot(), `opencode-actions-${Date.now()}`)
  await mkdir(dir, { recursive: true })
  return {
    resultPath: join(dir, "result.json"),
    transcriptPath: join(dir, "transcript.md"),
  }
}

export async function readResult(path: string): Promise<Record<string, any> | null> {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(await readFile(path, "utf8"))
  } catch {
    return null
  }
}

export async function writeResult(path: string, value: unknown) {
  await writeFile(path, JSON.stringify(value, null, 2), "utf8")
}

export async function appendLog(path: string, line: string) {
  await appendFile(path, line + "\n", "utf8")
}
