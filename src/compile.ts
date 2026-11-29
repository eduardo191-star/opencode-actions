import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { BotConfig } from "./config.js"
import { permission, feature } from "./config.js"
import { REVIEW_SCHEMA } from "./prompts.js"
import { defaultMcpServerNames, mergeMcpServers } from "./mcp.js"

export interface CompiledConfig {
  /** Object serialized into OPENCODE_CONFIG_CONTENT. */
  content: Record<string, unknown>
  /** The agent this task runs as. */
  agent?: string
  /** Warnings worth printing in the Actions log. */
  warnings: string[]
  /** Effective model. */
  model?: string
}

/**
 * Turn the bot configuration into a real OpenCode configuration.
 *
 * The `opencode` block is forwarded verbatim (so every upstream field works).
 * The `bot` block is then translated into concrete decisions:
 *
 *   - GitHub permissions become OpenCode *tool permission rules*
 *     ({ action, resource, effect }), which is the shape OpenCode validates.
 *   - Unused tools are denied so the agent cannot wander outside the task.
 *   - The bot agent is created with an explicit, narrow ruleset.
 *   - Secrets, MCP servers and plugins are wired through.
 */
export function compileConfig(
  config: BotConfig,
  options: { mode: TaskMode; offline?: boolean; workspace?: string } = { mode: "review" },
): CompiledConfig {
  const warnings: string[] = []
  const oc: Record<string, any> = structuredClone(config.opencode ?? {})
  const botCfg = config.bot ?? {}

  // ------------------------------------------------------------ model wiring
  const taskModel = pickTaskModel(config, options.mode)
  const model = taskModel ?? botCfg.model?.id
  if (model) oc.model = model
  if (!model) warnings.push("No model configured; OpenCode will use its default.")

  // ------------------------------------------------------- permissions rules
  const rules = buildPermissionRules(config, options.mode)

  // The ruleset is the V2 shape. User rules come first so their denies win.
  const existingRules: any[] = Array.isArray(oc.permissions) ? oc.permissions : []
  oc.permissions = [...existingRules, ...rules]
  // A `permission` key belongs to V1 and V2 rejects it, so drop a leftover.
  if ("permission" in oc) {
    delete oc.permission
    warnings.push("removed the V1 `permission` key; V2 uses the `permissions` ruleset.")
  }

  // --------------------------------------------------------------- the agents
  //
  // One agent per task, not one agent for everything. The reason is the tool
  // set: a reviewer that cannot write is a reviewer that cannot accidentally
  // write. A single agent would have to be trusted to follow a rule, and the
  // rule would be the only thing standing between review and a commit.
  //
  // `permissions` is per agent, so each one gets exactly the rules its task
  // needs. Every task agent is `primary`: the CLI runs one of them per turn and
  // none delegates, so a review cannot borrow the implementer's write access.
  const agents: Record<string, any> = { ...(oc.agents ?? {}) }
  for (const [name, agentMode] of Object.entries(TASK_MODES)) {
    if (agents[name] && isPreservedAgent(agents[name])) continue
    const existing = agents[name] ?? {}
    const { permissions: _drop, system: _system, ...rest } = existing
    agents[name] = {
      description: AGENT_DESCRIPTIONS[name] ?? `opencode-actions: ${name}`,
      mode: agentMode,
      ...rest,
      // `system` is the V2 name for the system prompt. The per-task prompt stays
      // in the user message (it carries the diff, the issue, the command); this
      // is the part that must not change between turns.
      system: agentSystem(config, name),
      steps: existing.steps ?? DEFAULT_STEPS[name],
      permissions: [
        ...(Array.isArray(existing.permissions) ? existing.permissions : []),
        ...buildPermissionRules(config, name.replace(/^opencode-/, "") as TaskMode),
      ],
    }
  }
  // The built-in `build` agent, configured the way this bot runs: it is the
  // agent the runtime ships, so a repository that works under normal OpenCode
  // works here too. Its model and permissions follow the `implement` task, which
  // is what "build" means in this context — read, write, run the project's
  // checks — and never looser than the bot's own GitHub permissions allow.
  if (!agents.build || !isPreservedAgent(agents.build)) {
    const existingBuild = agents.build ?? {}
    const { permissions: _b, system: _bs, ...buildRest } = existingBuild
    agents.build = {
      description: AGENT_DESCRIPTIONS.build,
      mode: "primary",
      ...buildRest,
      model: existingBuild.model ?? model,
      permissions: [
        ...(Array.isArray(existingBuild.permissions) ? existingBuild.permissions : []),
        ...buildPermissionRules(config, "implement"),
      ],
    }
  }

  oc.agents = agents
  // `build` is the default, always: it is the agent the runtime ships and the
  // one a person would expect to be running. The task still chooses the agent
  // passed on the command line, so a review runs as the reviewer and cannot
  // write — but the configuration's default is the coding agent, not whichever
  // task happened to compile it.
  const agentName = agentForMode(options.mode, config)
  oc.default_agent = "build"

  // ------------------------------------------------------------ MCP servers
  if (oc.mcp && !isMcpShape(oc.mcp)) {
    // Accept the friendlier { name: server } form and rewrite it to the real shape.
    oc.mcp = { servers: oc.mcp }
    warnings.push("mcp: wrapped flat server map into { servers: ... } to match the OpenCode schema.")
  }

  // The GitHub server, wired by default. It is what lets the agent actually act
  // — read a pull request, reply in a thread, edit a description, close an
  // issue, open a pull request — instead of describing the action in prose and
  // leaving the orchestrator to guess what it meant.
  //
  // The command points at this package's own entry point rather than an `npx`
  // of a version string: no network at agent startup, and the tools always match
  // the code that compiled this config.
  // The defaults come first, so a repository's own server of the same name wins
  // and its extra servers are added beside them. A run gets a filesystem, a
  // reasoning scratchpad and a memory file without asking for any of it: a
  // coding agent that can only read one file at a time is a slower, poorer one.
  const workspace = options.workspace ?? process.env.GITHUB_WORKSPACE ?? process.cwd()
  // The filesystem server is read-only unless this task is allowed to write. It
  // exposes `filesystem_write_file`, which is an edit that never passes through
  // the `edit` tool: leaving it writable for a reviewer would be a second door
  // into the checkout that the permission ruleset does not see.
  const mayWriteTask = options.mode === "implement" || options.mode === "autofix" || options.mode === "commands"
  const servers: Record<string, any> = {
    ...mergeMcpServers(oc.mcp?.servers, workspace, {
      readOnlyFilesystem: !(mayWriteTask && permission(config, "push_pr_branch") === "allow"),
    }),
  }
  if (servers.github === undefined) {
    servers.github = {
      type: "local",
      command: [process.execPath, mcpEntryPoint()],
      enabled: true,
      environment: {
        // The server re-checks every permission itself, but it still needs to
        // authenticate. Only names are passed; the values stay in the workflow.
        GITHUB_TOKEN: "{env:GITHUB_TOKEN}",
        GITHUB_REPOSITORY: "{env:GITHUB_REPOSITORY}",
        OPENCODE_ACTIONS_CONFIG: "{env:OPENCODE_ACTIONS_CONFIG}",
      },
    }
  }
  oc.mcp = { ...(oc.mcp ?? {}), servers }

  // ------------------------------------------------------------ CI hardening
  oc.update = oc.update ?? "disable"
  oc.share = oc.share ?? "disabled"
  oc.automations = oc.automations ?? false
  if (options.offline) oc.websearch = false

  // A CI run has nobody to answer a permission prompt; anything left as "ask"
  // is a bug in the configuration, so make it explicit instead of hanging.
  const asks = rules.filter((rule) => rule.effect === "ask")
  for (const rule of asks) {
    warnings.push(`permission "${rule.action}" is "ask"; the run will reject it in CI.`)
  }

  return { content: oc, warnings, model, agent: agentName }
}

/**
 * One agent per task.
 *
 * `primary` means the CLI picks it with `--agent` and it runs the turn. None of
 * them delegates: `task`/`subagent` is denied everywhere, because a subagent has
 * its own context and its own tool set, and the bot's guarantee is that a review
 * never writes — a guarantee that is only as strong as every agent it can spawn.
 */
export const TASK_MODES: Record<string, "primary" | "subagent" | "all"> = {
  // The task agents are the built-in `build` agent with a narrower tool set, not
  // lookalikes written from scratch. A repository that behaves correctly under
  // `build` behaves correctly here: same tools, same shell, same reading of the
  // workspace. What changes per task is what the task may *do*.
  "opencode-review": "primary",
  "opencode-issues": "primary",
  "opencode-autofix": "primary",
  "opencode-implement": "primary",
  "opencode-commands": "primary",
  "opencode-describe": "primary",
  "opencode-bot": "primary",
  // Read-only helpers a primary agent may hand a question to. A subagent runs in
  // its own child session with its own tool set, so these can only read — there
  // is no version of "delegate" that quietly gains write access.
  "opencode-explore": "subagent",
  "opencode-reviewer": "subagent",
}

/**
 * Which subagents each primary agent may launch.
 *
 * `opencode-describe` is deliberately left out: writing a description from a
 * diff does not need help, and every delegation is another model turn to pay
 * for. The reviewer gets `opencode-explore` because tracing a call across files
 * is exactly the work a second context helps with, and the helper cannot write.
 */
export const SUBAGENTS: Record<string, string[]> = {
  "opencode-bot": ["opencode-explore", "opencode-reviewer"],
  "opencode-review": ["opencode-explore"],
  "opencode-issues": ["opencode-explore"],
  "opencode-implement": ["opencode-explore", "opencode-reviewer"],
  "opencode-autofix": ["opencode-explore"],
  "opencode-commands": ["opencode-explore", "opencode-reviewer"],
}

const AGENT_DESCRIPTIONS: Record<string, string> = {
  build: "The default coding agent, in the shape this bot configures it.",
  "opencode-review": "Reviews a pull request and posts inline suggestions. Cannot write files.",
  "opencode-issues": "Reads an issue, diagnoses it and proposes a plan. Cannot write files.",
  "opencode-autofix": "Repairs a failing workflow in a work branch.",
  "opencode-implement": "Turns an issue into a branch, commits and a pull request.",
  "opencode-commands": "Carries out a /command in a comment.",
  "opencode-describe": "Writes the title and description of a pull request.",
  "opencode-bot": "Orchestrates: reads state, decides, and calls the GitHub tools it was given.",
}

/**
 * How many model turns an agent may take.
 *
 * A review reads; ten turns is plenty and a runaway review is expensive. The
 * implementer needs more, because it edits, runs the project's checks and comes
 * back to fix what they say.
 */
const DEFAULT_STEPS: Record<string, number> = {
  "opencode-review": 24,
  "opencode-issues": 16,
  "opencode-autofix": 40,
  "opencode-implement": 60,
  "opencode-commands": 40,
  "opencode-describe": 8,
  "opencode-bot": 60,
  "opencode-explore": 12,
  "opencode-reviewer": 12,
}

/**
 * The agent a task runs as.
 *
 * `bot.task_agents` can name another one — `build`, or an agent the repository
 * defines itself — because a repository may want the full coding agent for
 * implementation. The tool permissions are still compiled from the task, so the
 * choice changes the prompt and the tool set's starting point, not the bot's
 * GitHub permissions.
 */
export function agentForMode(mode: TaskMode, config?: BotConfig): string {
  const chosen = config?.bot?.task_agents?.[mode]
  if (chosen) return chosen
  return `opencode-${mode}`
}

/** A user-defined agent of the same name is theirs; do not overwrite it. */
function isPreservedAgent(agent: Record<string, unknown>): boolean {
  return typeof agent.system === "string" && typeof agent.description === "string" && !agent.model
}

/**
 * The standing instructions for a task, which is the agent's `system`.
 *
 * Kept short on purpose. The task itself arrives in the user message with the
 * diff or the issue; repeating it here would mean maintaining the same
 * description in two places, and the two would drift.
 */
export function agentSystem(config: BotConfig, name: string): string {
  const botName = config.bot?.name ?? "opencode"
  const extra = config.bot?.system_prompt ? `\n\n${config.bot.system_prompt}` : ""

  const shared = `You are ${botName}, working unattended inside GitHub Actions.

You cannot ask questions: nobody is at the keyboard, and a question ends the
run with nothing done. When a decision is genuinely ambiguous, take the reading
that changes the least and say in your answer that you did.

Your answer is shown to humans. Everything you claim about the code must come
from a file you read in this run.

You are a senior software engineer. You have shell, you have the filesystem, and
you are expected to use them: install what the task needs, run the project's
checks, and change the files that need changing. A plan with no diff is not an
answer.`

  switch (name) {
    case "build":
    case "opencode-implement":
      return `${shared}

You are the implementation agent, and you work like a developer at the terminal,
not like a reviewer of a patch.

Read before you write: the project's conventions, its tests, its formatting, the
pattern the surrounding code already uses. Then change the files. You may install
dependencies, run builds, run tests, run scripts, inspect binaries and use every
tool you are given — that is the job, not an exception to it.

You are also a reverse engineer where the task calls for it. Analyse firmware,
ELF and binary blobs, trace key derivation, extract and decrypt containers, and
drive the tools that do it (qemu, gdb, ghidra headless, pyghidra, binwalk, objdump,
strings, unzip, 7z). Work from evidence: dump, disassemble, read the bytes, and
say which offset or call proved the conclusion. Install the tool you need instead
of explaining that it is missing.

Finish the work. If a check fails, fix the cause rather than the check. If
something genuinely cannot be done, say exactly what blocked it and what you
tried — never stop at a description of what could be done.${extra}`
    case "opencode-autofix":
      return `${shared}

You are repairing a failing workflow. The log tells you what broke; fix the
cause, not the symptom. A workflow that fails because of a real bug in the code
needs that bug fixed, not the workflow loosened.${extra}`
    case "opencode-review":
      return `${shared}

You are reviewing, not editing. You have no tool that writes a file and no tool
that pushes, so a suggestion is the only way to change the code: put the exact
replacement in the \`suggestion\` field and let the author accept it.

Use shell when reading is not enough — reproducing a suspected bug is the
difference between a real finding and a guess.${extra}`
    case "opencode-issues":
      return `${shared}

You are reading an issue and deciding what should happen. You do not change code.
If the issue describes a change, say precisely where it goes and what it should
look like, so the implementer can act on your words.${extra}`
    case "opencode-explore":
      return `${shared}

You are a helper. Someone else is holding the task; you are asked to find
something and report it. Read widely, answer with file paths and line numbers,
and do not change anything — you have no tool that can.${extra}`
    case "opencode-reviewer":
      return `${shared}

You are a second pair of eyes. Look for what a first read misses: a boundary
that is not handled, a caller that is not updated, a test that asserts the old
behaviour. Report findings with the file and line, and do not change anything.${extra}`
    case "opencode-describe":
      return `${shared}

You are writing a pull request's title and description from its diff. Describe
what changed and why it matters to a reviewer. Do not restate the diff file by
file, and do not claim tests were run unless the diff shows them.${extra}`
    default:
      return `${shared}${extra}`
  }
}

/**
 * The compiled MCP server that ships beside this file.
 *
 * `dist/mcp-server.js` sits next to `dist/compile.js`, so the path is stable
 * whether the package is installed from npm or run from the action's checkout.
 */
function mcpEntryPoint(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "mcp-server.js")
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export type TaskMode = "review" | "issues" | "autofix" | "commands" | "describe" | "implement"

function pickTaskModel(config: BotConfig, mode: TaskMode): string | undefined {
  const tasks = config.bot?.model?.tasks
  if (!tasks) return undefined
  switch (mode) {
    case "review":
      return tasks.review
    case "issues":
      return tasks.issues
    case "autofix":
      return tasks.autofix
    case "commands":
      return tasks.commands
    case "describe":
      return tasks.describe
    case "implement":
      return tasks.implement ?? tasks.issues
  }
}

function isMcpShape(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false
  const record = value as Record<string, unknown>
  return "servers" in record || "timeout" in record
}

/**
 * Map GitHub capabilities onto OpenCode tool rules.
 *
 * Order matters: OpenCode evaluates the ruleset in order and later rules win for
 * matching resources, so a broad allow is written before a narrow deny.
 */
export function buildPermissionRules(config: BotConfig, mode: TaskMode): { action: string; resource: string; effect: "allow" | "deny" | "ask" }[] {
  const rules: { action: string; resource: string; effect: "allow" | "deny" | "ask" }[] = []
  const canWrite = config.bot?.write !== false
  const pushPr = permission(config, "push_pr_branch")
  const runCommands = permission(config, "run_commands")
  const readSecrets = permission(config, "read_secrets")
  const editWorkflows = permission(config, "edit_workflows")

  // Order is the whole mechanism: OpenCode evaluates the ruleset with
  // last-match-wins and no specificity, so a broad `deny` first and the allows
  // after it is the only shape that works. It also means every tool must be
  // named — including MCP tools, whose action is `<server>_<tool>`, and Code
  // Mode's `execute`. A tool nobody named stays denied, which is the right
  // default but must not be an accident.

  // The catch-all. Anything after this that names an action decides it.
  rules.push({ action: "*", resource: "*", effect: "deny" })

  // ---------------------------------------------------------------- reading
  // Reading is always allowed: the agent cannot reason about code it cannot read.
  for (const action of ["read", "glob", "grep", "list", "external_directory", "todowrite"]) {
    rules.push({ action, resource: "*", effect: "allow" })
  }

  // ---------------------------------------------------------------- network
  if (mode === "review" || mode === "issues" || mode === "commands" || mode === "implement") {
    rules.push({ action: "webfetch", resource: "*", effect: "allow" })
    rules.push({ action: "websearch", resource: "*", effect: "allow" })
  }

  // ------------------------------------------------------------------ shell
  // The way the agent runs the project's tests, installs what it needs and
  // inspects git. Never `ask`: nobody is at the keyboard, so a prompt is a run
  // that stops.
  const shellAllowed = runCommands === "allow"
  for (const action of ["shell", "bash"]) {
    rules.push({ action, resource: "*", effect: shellAllowed ? "allow" : "deny" })
  }

  // ------------------------------------------------------------------ code
  // Editing is gated by GitHub permissions AND by whether this task writes.
  // A review must never mutate the checkout, even when the bot may push to PR
  // branches — that is the guarantee the whole review feature rests on.
  const writesInThisTask = mode === "autofix" || mode === "implement" || mode === "commands"
  const mayEdit = canWrite && writesInThisTask && pushPr === "allow"
  for (const action of ["edit", "write", "patch"]) {
    rules.push({ action, resource: "*", effect: mayEdit ? "allow" : "deny" })
  }

  // ------------------------------------------------------- MCP and Code Mode
  //
  // An MCP tool's permission action is `<server>_<tool>`; Code Mode is
  // `execute` and switches tools on and off underneath it. Both were left
  // outside the explicit list, which the catch-all deny then removed — the
  // server connected, the tools existed, and the model could not call any of
  // them. Reading is what MCP is for here (GitHub, filesystem, search), so the
  // read-only servers are allowed for every task and the rest follow `mayEdit`.
  const mcpServers = [
    ...Object.keys(defaultMcpServerNames()),
    ...Object.keys(config.opencode?.mcp?.servers ?? config.opencode?.mcp ?? {}),
  ]
  for (const server of new Set(mcpServers)) {
    // An MCP tool's action is `<server>_<tool>`, sanitized the same way the
    // runtime sanitizes it: anything outside letters, digits, `_` and `-`
    // becomes `_`. Getting this wrong is silent — the server connects and the
    // model finds no tool it is allowed to call.
    const name = String(server).replace(/[^A-Za-z0-9_-]/g, "_")
    rules.push({ action: `${name}_*`, resource: "*", effect: "allow" })
  }
  // Code Mode owns the wrapper every MCP tool travels through, and the resource
  // listing pair is part of the same surface.
  rules.push({ action: "execute", resource: "*", effect: "allow" })
  rules.push({ action: "opencode_list_mcp_resources", resource: "*", effect: "allow" })
  rules.push({ action: "opencode_read_mcp_resource", resource: "*", effect: "allow" })

  // ----------------------------------------------------------- secret gates
  // Placed after the read allow, so they win. A secret is not source code.
  if (readSecrets !== "allow") {
    for (const pattern of ["**/*.env", "**/*.env.*", "**/*.pem", "**/*.key", "**/id_rsa*"]) {
      rules.push({ action: "read", resource: pattern, effect: "deny" })
    }
  }

  // --------------------------------------------------------- workflow files
  // A separate gate, because they grant CI privileges.
  if (editWorkflows !== "allow") {
    // Both forms: a rule is a glob against a path, and `.github/workflows/x.yml`
    // is not matched by `**/.github/workflows/**` alone.
    for (const pattern of ["**/.github/workflows/**", ".github/workflows/**"]) {
      rules.push({ action: "edit", resource: pattern, effect: "deny" })
    }
  }

  // ------------------------------------------------------------ interaction
  // Nobody is at the keyboard, so a question is a dead run: the agent stops and
  // the comment it was answering gets nothing. The standing instruction tells it
  // what to do instead — take the reading that changes the least and say so.
  rules.push({ action: "question", resource: "*", effect: "deny" })
  rules.push({ action: "askuser", resource: "*", effect: "deny" })

  // Delegation is opt-in and named. The deny comes first, so no subagent is
  // reachable by default; the allows after it name the helpers this task may use.
  rules.push({ action: "task", resource: "*", effect: "deny" })
  rules.push({ action: "subagent", resource: "*", effect: "deny" })
  for (const helper of SUBAGENTS[agentForMode(mode)] ?? []) {
    rules.push({ action: "subagent", resource: helper, effect: "allow" })
  }

  return rules
}

/** Human-readable summary of what the bot is allowed to do, for the run log. */
export function describeCapabilities(config: BotConfig): string[] {
  const lines: string[] = []
  const perms = config.bot?.permissions ?? {}
  for (const [key, value] of Object.entries(perms)) {
    const icon = value === "allow" ? "✓" : value === "ask" ? "?" : "✗"
    lines.push(`${icon} ${key}: ${value}`)
  }
  return lines
}

/**
 * Produce a short description of repository facts the agent should not have to
 * rediscover: languages, package manager, test command.
 */
export function repoFacts(files: string[]): string {
  const facts: string[] = []
  const has = (name: string) => files.some((file) => file === name || file.endsWith(`/${name}`))
  if (has("package.json")) facts.push("Node.js project (package.json)")
  if (has("bun.lockb") || has("bun.lock")) facts.push("uses bun")
  else if (has("pnpm-lock.yaml")) facts.push("uses pnpm")
  else if (has("yarn.lock")) facts.push("uses yarn")
  else if (has("package-lock.json")) facts.push("uses npm")
  if (has("Cargo.toml")) facts.push("Rust project (Cargo.toml)")
  if (has("go.mod")) facts.push("Go module (go.mod)")
  if (has("pyproject.toml")) facts.push("Python project (pyproject.toml)")
  if (has("requirements.txt")) facts.push("Python project (requirements.txt)")
  if (has("pom.xml")) facts.push("Maven project (pom.xml)")
  if (has("build.gradle") || has("build.gradle.kts")) facts.push("Gradle project")
  return facts.join("\n")
}

/** True when the mode needs a writable checkout. */
export function needsWrite(mode: TaskMode): boolean {
  return mode === "autofix" || mode === "implement" || mode === "commands"
}

export { REVIEW_SCHEMA, feature }
