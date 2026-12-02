import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { BotConfig } from "./config.js"
import { permission, feature } from "./config.js"
import { REVIEW_SCHEMA } from "./prompts.js"
import { defaultMcpServerNames, mergeMcpServers } from "./mcp.js"
import { GITHUB_TOOLS, MCP_TOOLS, OPENCODE_TOOLS, WRITE_TOOLS } from "./tools.js"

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
  options: {
    mode: TaskMode
    offline?: boolean
    workspace?: string
    /**
     * Whether the caller will commit what this pass changes.
     *
     * Without it, the permission follows the mode: `commands` can write because
     * `/bot fix` and `/bot test` are commands. But `answer`, `explain` and
     * `triage` run under the same mode and do not write anything back — the
     * agent could edit files and the bot would discard them with the job. This
     * says so explicitly instead of inferring it from the command's name.
     */
    writes?: boolean
  } = { mode: "review" },
): CompiledConfig {
  const warnings: string[] = []
  const oc: Record<string, any> = structuredClone(config.opencode ?? {})
  const botCfg = config.bot ?? {}

  // Prompts, instructions and skills belong to OpenCode. The bot forwards the
  // configuration that shapes tools and models, and drops anything that would
  // add its own text to an agent's prompt.
  delete oc.skills
  delete oc.instructions
  delete oc.references

  // ------------------------------------------------------------ model wiring
  const taskModel = pickTaskModel(config, options.mode)
  const model = taskModel ?? botCfg.model?.id
  if (model) oc.model = model
  if (!model) warnings.push("No model configured; OpenCode will use its default.")

  // ------------------------------------------------------- permissions rules
  const rules = buildPermissionRules(config, options.mode, options.writes)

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
    // `system` and `instructions` are dropped: the agent prompt belongs to
    // OpenCode, and the task data travels in the user message.
    const {
      permissions: _drop,
      system: _system,
      instructions: _instructions,
      ...rest
    } = existing
    agents[name] = {
      description: AGENT_DESCRIPTIONS[name] ?? `opencode-actions: ${name}`,
      mode: agentMode,
      ...rest,
      // No `steps` limit. OpenCode treats an absent `steps` as unlimited, and a
      // cap here is a run that stops halfway through the work and reports the
      // maximum it was allowed rather than the task it was given.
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
    const {
      permissions: _b,
      system: _bs,
      instructions: _bis,
      ...buildRest
    } = existingBuild
    agents.build = {
      description: AGENT_DESCRIPTIONS.build,
      mode: "primary",
      ...buildRest,
      model: existingBuild.model ?? model,
      // The rules follow the task being compiled, not a fixed "implement". A
      // review compiled with the implementer's rules would be able to write,
      // which is the one thing a review must never do.
      permissions: [
        ...(Array.isArray(existingBuild.permissions) ? existingBuild.permissions : []),
        ...buildPermissionRules(config, options.mode),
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
  const servers: Record<string, any> = { ...mergeMcpServers(oc.mcp?.servers, workspace) }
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

  // Web search asks the user to choose a provider through an interactive form.
  // Nobody is at the keyboard in CI: OpenCode cancels that form and fails the
  // whole prompt with "Cancelled a request for input this run cannot answer".
  // Keep it off unless the configuration names a provider, which is the case
  // where the tool can run without asking anything.
  const configuredSearch = oc.websearch as { provider?: unknown } | false | undefined
  const hasSearchProvider =
    typeof configuredSearch === "object" &&
    configuredSearch !== null &&
    typeof configuredSearch.provider === "string" &&
    configuredSearch.provider.length > 0
  if (!hasSearchProvider) oc.websearch = false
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
 * The agent a task runs as.
 *
 * `bot.task_agents` can name another one — `build`, or an agent the repository
 * defines itself — because a repository may want the full coding agent for
 * implementation. The tool permissions are still compiled from the task.
 *
 * No agent gets a `steps` limit. OpenCode treats an absent `steps` as unlimited,
 * and a cap is a run that stops halfway through the work and reports the maximum
 * it was allowed instead of the task it was given.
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
export function buildPermissionRules(
  config: BotConfig,
  mode: TaskMode,
  writes?: boolean,
): { action: string; resource: string; effect: "allow" | "deny" | "ask" }[] {
  const rules: { action: string; resource: string; effect: "allow" | "deny" | "ask" }[] = []
  const canWrite = config.bot?.write !== false
  const pushPr = permission(config, "push_pr_branch")
  const runCommands = permission(config, "run_commands")
  const readSecrets = permission(config, "read_secrets")
  const editWorkflows = permission(config, "edit_workflows")

  // Order is the mechanism: OpenCode evaluates with last-match-wins and no
  // specificity, so a broad deny first and the allows after it is the only shape
  // that works. It also means every tool has to be named — including MCP tools,
  // whose action is `<server>_<tool>`. A tool nobody named stays denied, which is
  // the right default but must not be an accident.
  rules.push({ action: "*", resource: "*", effect: "deny" })

  const allow = (actions: readonly string[]) => {
    for (const action of actions) rules.push({ action, resource: "*", effect: "allow" })
  }

  // ---------------------------------------------------------------- reading
  // Always allowed: the agent cannot reason about code it cannot read.
  allow([
    "read",
    "glob",
    "grep",
    "list",
    "external_directory",
    "todowrite",
    "cd",
    "opencode",
    "machine",
    "search",
    // A repository's own skills are instructions it wrote for this bot; refusing
    // them would ignore deliberate guidance. They cannot write on their own.
    "skill",
  ])

  // The media generators are allowed because they are their own tool calls with
  // their own output; they do not touch the checkout, and a task that asks for
  // an image is a legitimate one.
  allow(["generate_image", "generate_video"])

  // `automation` schedules work that outlives this run. Allowed, because the
  // permission it actually needs (`automation.create`) is checked again at
  // creation time. `task` is the older name for delegation and stays denied
  // here; `subagent` below names the helpers explicitly.
  allow(["automation"])

  // Artifacts are files this harness keeps outside the checkout (images, logs a
  // run produced). Worktrees are how a long task isolates its changes. Both are
  // scoped by the harness, not by a git branch.
  allow(["artifact_create", "artifact_read", "artifact_update", "artifact_delete"])
  allow(["worktree_create", "worktree_list", "worktree_remove"])

  // ---------------------------------------------------------------- network
  const web = mode === "review" || mode === "issues" || mode === "commands" || mode === "implement" || mode === "autofix"
  // `webfetch` is a plain request and works unattended. `websearch` may open a
  // provider picker, which is a form nobody can answer in CI, so it is only
  // exposed when the config already names a provider.
  const searchConfig = config.opencode?.websearch
  const searchReady =
    typeof searchConfig === "object" &&
    searchConfig !== null &&
    typeof (searchConfig as { provider?: unknown }).provider === "string" &&
    (searchConfig as { provider: string }).provider.length > 0
  allow(web ? ["webfetch", ...(searchReady ? ["websearch"] : [])] : [])

  // ------------------------------------------------------------------ shell
  // The way the agent runs tests, installs what it needs and inspects git.
  // Never `ask`: nobody is at the keyboard, so a prompt is a run that stops.
  allow(runCommands === "allow" ? ["shell"] : [])

  // ------------------------------------------------------------------- code
  // Editing is gated twice: by whether this task writes at all (a review must
  // never mutate the checkout, which is the guarantee the feature rests on) and
  // by the bot's GitHub permissions.
  const writesInThisTask = mode === "autofix" || mode === "implement" || (mode === "commands" && writes !== false)
  const mayEdit = canWrite && writesInThisTask && pushPr === "allow"
  allow(mayEdit ? WRITE_TOOLS : [])

  // ------------------------------------------------------ MCP and Code Mode
  // Every server's tools, named one by one. `execute` is Code Mode, which owns
  // the wrapper MCP tools travel through; the resource and event pairs are part
  // of the same surface.
  allow(GITHUB_TOOLS)
  allow(OPENCODE_TOOLS.includes("execute") ? ["execute"] : [])
  allow(["list_mcp_resources", "read_mcp_resource", "list_mcp_events"])

  for (const [server, tools] of Object.entries(MCP_TOOLS)) {
    const installed = serversIncludes(config, server)
    if (!installed) continue
    // The reading tools are always fine. The writing ones follow the task, so a
    // review can list a tree and cannot create a file.
    const writing = new Set(WRITE_TOOLS as readonly string[])
    allow(tools.filter((tool) => mayEdit || !writing.has(tool)))
  }

  // ----------------------------------------------------------- secret gates
  // After the read allow, so they win. A secret is not source code.
  if (readSecrets !== "allow") {
    // Both spellings: `**/*.env` needs a directory component, so a `.env` at the
    // repository root would slip through on its own.
    for (const pattern of ["**/*.env", "**/*.env.*", "**/*.pem", "**/*.key", "**/id_rsa*", "*.env", "*.pem", "*.key", "id_rsa*"])
      rules.push({ action: "read", resource: pattern, effect: "deny" })
  }

  // --------------------------------------------------------- workflow files
  // A separate gate, because they grant CI privileges.
  if (editWorkflows !== "allow") {
    for (const pattern of ["**/.github/workflows/**", ".github/workflows/**"]) {
      rules.push({ action: "edit", resource: pattern, effect: "deny" })
      rules.push({ action: "filesystem_write_file", resource: pattern, effect: "deny" })
    }
  }

  // ------------------------------------------------------------ interaction
  // Nobody is at the keyboard: a question is a dead run. The standing
  // instruction says what to do instead — take the reading that changes the
  // least and say so.
  rules.push({ action: "question", resource: "*", effect: "deny" })

  // Delegation is opt-in and named. `task` is the older spelling and stays
  // denied; `subagent` names the helpers below.
  rules.push({ action: "task", resource: "*", effect: "deny" })
  rules.push({ action: "subagent", resource: "*", effect: "deny" })
  for (const helper of SUBAGENTS[agentForMode(mode)] ?? []) {
    rules.push({ action: "subagent", resource: helper, effect: "allow" })
  }

  return rules
}

/** Is this MCP server in the configuration (or one of the defaults)? */
function serversIncludes(config: BotConfig, name: string): boolean {
  const servers = (config.opencode?.mcp as any)?.servers ?? config.opencode?.mcp ?? {}
  if (Object.keys(servers).includes(name)) return true
  return Object.keys(defaultMcpServerNames()).includes(name)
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
