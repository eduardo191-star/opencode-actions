/**
 * The contract between three programs that are deployed separately.
 *
 * The runner inside the workflow produces these events, the Worker stores them,
 * and the browser renders them. They live in one file because a change to the
 * shape has to reach all three in the same commit: if the runner starts sending
 * `kind: "tool_call"` and the UI still matches `"tool"`, the timeline goes quiet
 * and nothing reports an error — the events are stored, the page just ignores
 * them.
 */

/** What a run is doing. `queued` exists between the dispatch and the first step. */
export type RunStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled"

/** Why the run exists. Derived from the GitHub event, not from the task. */
export type RunTrigger = "issue" | "pull_request" | "issue_comment" | "pull_request_review_comment" | "push" | "workflow_run" | "manual"

/** Which agent ran. The set is the compiled configuration's. */
export type TaskMode = "review" | "issues" | "autofix" | "commands" | "describe" | "implement"

/**
 * One thing that happened during a run.
 *
 * The kinds mirror `RunResult` and the renderer in `src/runner.ts`: the same
 * distinction between narration and answer exists here, and `reasoning` is kept
 * because it is the only record of *why* a tool was called.
 */
export type TraceEvent =
  | { kind: "step"; payload: StepPayload }
  | { kind: "reasoning"; payload: { text: string } }
  | { kind: "text"; payload: { text: string } }
  | { kind: "tool"; payload: ToolPayload }
  | { kind: "tool_output"; payload: { text: string; error?: string } }
  | { kind: "note"; payload: { text: string } }
  | { kind: "summary"; payload: SummaryPayload }
  | { kind: "error"; payload: { message: string } }

export interface StepPayload {
  /** The agent and model this step is running as. */
  agent?: string
  model?: string
  /** `tool-calls`, `stop`, `length` — the model's reason for ending the step. */
  reason?: string
  cost?: number
  tokens?: TokenCounts
}

export interface ToolPayload {
  name: string
  input: Record<string, unknown>
  status?: "completed" | "error"
  /** Present when `status` is `error`. */
  error?: string
  /**
   * The change an editing tool made (`edit`, `write`, `patch`), from the tool's
   * `state.metadata.diff`. It is the only record of what the tool did to the
   * file, and the trace page renders it as one.
   */
  diff?: string
  /** Characters cut from `diff`, when it was too large to store whole. */
  truncated?: number
}

export interface SummaryPayload {
  model?: string
  cost: number
  tokens: TokenCounts
  durationMs: number
  tools: number
  reasoning?: number
}

export interface TokenCounts {
  input?: number
  output?: number
  reasoning?: number
  cacheRead?: number
  cacheWrite?: number
}

/**
 * A trace event as stored, with the ordering the runner assigned it.
 *
 * An intersection rather than `extends`: `TraceEvent` is a union, and TypeScript
 * cannot extend one. The alias keeps the call sites reading the same way.
 */
export type StoredTraceEvent = TraceEvent & { seq: number; at: string }

/** A row of `runs`, as the API returns it. */
export interface RunSummary {
  id: number
  repository: string
  githubRunId: number | null
  trigger: RunTrigger
  threadNumber: number | null
  task: TaskMode | null
  agent: string | null
  model: string | null
  reasoning: string | null
  status: RunStatus
  branch: string | null
  request: string | null
  startedAt: string
  finishedAt: string | null
  durationMs: number | null
  costUsd: number | null
  tokens: TokenCounts
  error: string | null
  answer: string | null
  /** The room a page subscribes to for the live view. */
  traceKey: string | null
}

export interface RunDetail extends RunSummary {
  trace: StoredTraceEvent[]
}

/** The signed-in person, as the UI is allowed to see them. */
export interface Viewer {
  login: string
  name: string | null
  avatarUrl: string | null
}

/** A repository the bot is installed on, with what the viewer may do there. */
export interface RepoAccess {
  fullName: string
  owner: string
  name: string
  private: boolean
  defaultBranch: string
  /** The viewer's permission on it: `admin`, `maintain`, `push`, `triage`, `pull`. */
  permission: string
  /** Whether that permission is enough to change what the bot does. */
  canConfigure: boolean
}

/** A model the configuration may name, with what it costs to run. */
export interface ModelOption {
  id: string
  provider: string
  name: string
  /** The reasoning levels the provider maps to variants, when it has any. */
  reasoning: string[]
  contextWindow: number | null
  /** Whether the provider is configured, i.e. whether this can actually run. */
  available: boolean
}

/** One entry of the bot's answer to `--mode commands`. */
export interface CommandOption {
  command: string
  description: string
  group: string
}

/** Everything the configuration editor needs to offer choices instead of free text. */
export interface ConfigOptions {
  models: ModelOption[]
  commands: CommandOption[]
  /** The task names `bot.task_agents` accepts. */
  tasks: TaskMode[]
  /** The agent names the compiled config defines. */
  agents: string[]
  /** MCP servers the bot knows how to install, with the arguments each needs. */
  mcpServers: McpServerOption[]
  skills: SkillOption[]
}

export interface McpServerOption {
  name: string
  package: string
  version: string
  description: string
  /** Arguments that are required for it to start at all. */
  requiredArgs: string[]
  envVars: string[]
  /** The tools it exposes, so a permission rule can name one. */
  tools: string[]
}

export interface SkillOption {
  name: string
  description: string
  /** Where it came from: a repository, a path in the config repo, or inline. */
  source: string
}
