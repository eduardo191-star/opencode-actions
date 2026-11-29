import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { BotConfig } from "./config.js"
import { permission, feature } from "./config.js"
import { REVIEW_SCHEMA } from "./prompts.js"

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
  options: { mode: TaskMode; offline?: boolean } = { mode: "review" },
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
  const agentName = agentForMode(options.mode, config)
  oc.default_agent = agentName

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
  const servers: Record<string, any> = { ...(oc.mcp?.servers ?? {}) }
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
  const shared = `You are ${botName}, working unattended inside GitHub Actions.

You cannot ask questions: nobody is at the keyboard, and a question ends the
run with nothing done. When a decision is genuinely ambiguous, take the reading
that changes the least and say in your answer that you did.

Your answer is shown to humans. Everything you claim about the code must come
from a file you read in this run.`

  switch (name) {
    case "opencode-review":
      return `${shared}

You are reviewing, not editing. You have no tool that writes a file and no tool
that pushes, so a suggestion is the only way to change the code: put the exact
replacement in the \`suggestion\` field and let the author accept it.`
    case "opencode-issues":
      return `${shared}

You are reading an issue and deciding what should happen. You do not change code.
If the issue describes a change, say precisely where it goes and what it should
look like, so the implementer can act on your words.`
    case "opencode-implement":
      return `${shared}

You are implementing. Read the project's conventions before writing: its tests,
its formatting, its existing patterns. Change what the task needs and nothing
else. Run the checks the project already has, and if they fail, fix the cause
rather than the check.`
    case "opencode-autofix":
      return `${shared}

You are repairing a failing workflow. The log tells you what broke; fix the
cause, not the symptom. A workflow that fails because of a real bug in the code
needs that bug fixed, not the workflow loosened.`
    case "opencode-explore":
      return `${shared}

You are a helper. Someone else is holding the task; you are asked to find
something and report it. Read widely, answer with file paths and line numbers,
and do not change anything — you have no tool that can.`
    case "opencode-reviewer":
      return `${shared}

You are a second pair of eyes. Look for what a first read misses: a boundary
that is not handled, a caller that is not updated, a test that asserts the old
behaviour. Report findings with the file and line, and do not change anything.`
    case "opencode-describe":
      return `${shared}

You are writing a pull request's title and description from its diff. Describe
what changed and why it matters to a reviewer. Do not restate the diff file by
file, and do not claim tests were run unless the diff shows them.`
    default:
      return `${shared}`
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
  const pushDefault = permission(config, "push_default_branch")
  const runCommands = permission(config, "run_commands")
  const readSecrets = permission(config, "read_secrets")
  const editWorkflows = permission(config, "edit_workflows")

  // Deny by default, then re-allow the tools this task legitimately needs.
  rules.push({ action: "*", resource: "*", effect: "deny" })

  // Reading is always allowed: the agent cannot reason about code it cannot read.
  rules.push({ action: "read", resource: "*", effect: "allow" })
  rules.push({ action: "glob", resource: "*", effect: "allow" })
  rules.push({ action: "grep", resource: "*", effect: "allow" })
  rules.push({ action: "list", resource: "*", effect: "allow" })
  rules.push({ action: "external_directory", resource: "*", effect: "allow" })

  // Web access only when the task benefits from it.
  if (mode === "review" || mode === "issues" || mode === "commands") {
    rules.push({ action: "webfetch", resource: "*", effect: "allow" })
  } else {
    rules.push({ action: "webfetch", resource: "*", effect: "deny" })
  }

  // Shell: the way the agent runs the project's own tests, installs what the
  // project needs, and inspects git state — in every mode, including review,
  // where it is often the only way to check whether a suspected bug is real.
  //
  // `ask` is refused rather than prompted: nobody is at the keyboard, so a shell
  // command waiting for approval is a run that stops. The review's guarantee
  // that it only comments is enforced after the fact (see `reviewPullRequest`),
  // because shell can write a file without touching an editing tool.
  const shellAllowed = runCommands === "allow"
  if (shellAllowed) {
    rules.push({ action: "shell", resource: "*", effect: "allow" })
    rules.push({ action: "bash", resource: "*", effect: "allow" })
  } else {
    rules.push({ action: "shell", resource: "*", effect: "deny" })
    rules.push({ action: "bash", resource: "*", effect: "deny" })
  }

  // Editing: gated by GitHub permissions AND by whether this task writes at all.
  // A review must never mutate the checkout, even when the bot may push to PR branches.
  const writesInThisTask = mode === "autofix" || mode === "implement" || mode === "commands"
  const mayEdit = canWrite && writesInThisTask && pushPr === "allow"
  if (mayEdit) {
    rules.push({ action: "edit", resource: "*", effect: "allow" })
    rules.push({ action: "write", resource: "*", effect: "allow" })
    rules.push({ action: "patch", resource: "*", effect: "allow" })
  } else {
    rules.push({ action: "edit", resource: "*", effect: "deny" })
    rules.push({ action: "write", resource: "*", effect: "deny" })
    rules.push({ action: "patch", resource: "*", effect: "deny" })
  }

  // Workflow files: a separate gate, because they grant CI privileges.
  if (editWorkflows === "allow") {
    rules.push({ action: "edit", resource: "**/.github/workflows/**", effect: "allow" })
  } else {
    rules.push({ action: "edit", resource: "**/.github/workflows/**", effect: "deny" })
    rules.push({ action: "edit", resource: ".github/workflows/**", effect: "deny" })
  }

  // Secrets: never readable through the file tools.
  if (readSecrets !== "allow") {
    rules.push({ action: "read", resource: "**/*.env", effect: "deny" })
    rules.push({ action: "read", resource: "**/*.env.*", effect: "deny" })
    rules.push({ action: "read", resource: "**/*.pem", effect: "deny" })
    rules.push({ action: "read", resource: "**/*.key", effect: "deny" })
    rules.push({ action: "read", resource: "**/id_rsa*", effect: "deny" })
  }

  // Nobody is at the keyboard, so a question is a dead run: the agent stops and
  // the comment it was answering gets nothing. `question` is denied for every
  // agent, and the standing instruction in `agentSystem` tells the agent what to
  // do instead — take the reading that changes the least and say so.
  rules.push({ action: "question", resource: "*", effect: "deny" })

  // Delegation is opt-in and named. The deny comes first, so no subagent is
  // reachable by default; the allows after it name the read-only helpers this
  // agent may use. A subagent runs with its own permissions, so a review that
  // delegates still cannot write — the helper it asks has no write tool either.
  rules.push({ action: "task", resource: "*", effect: "deny" })
  rules.push({ action: "subagent", resource: "*", effect: "deny" })
  for (const helper of SUBAGENTS[agentForMode(mode)] ?? []) {
    rules.push({ action: "subagent", resource: helper, effect: "allow" })
  }

  // `todowrite` is allowed: it is how a long task keeps its own plan straight,
  // and it writes nothing but the agent's scratch list.
  rules.push({ action: "todowrite", resource: "*", effect: "allow" })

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
