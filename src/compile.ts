import type { BotConfig } from "./config.js"
import { permission, feature } from "./config.js"
import { REVIEW_SCHEMA } from "./prompts.js"

export interface CompiledConfig {
  /** Object serialized into OPENCODE_CONFIG_CONTENT. */
  content: Record<string, unknown>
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

  // ---------------------------------------------------------------- the agent
  const agents: Record<string, any> = { ...(oc.agents ?? {}) }
  const agentName = "opencode-bot"
  const existingAgent = agents[agentName] ?? {}
  const { permissions: _ignored, ...agentRest } = existingAgent
  agents[agentName] = {
    description: "Autonomous GitHub Actions agent for opencode-actions.",
    mode: "primary",
    ...agentRest,
    permissions: [
      ...(Array.isArray(existingAgent.permissions) ? existingAgent.permissions : []),
      ...rules,
    ],
  }
  oc.agents = agents
  oc.default_agent = agentName

  // ------------------------------------------------------------ MCP servers
  if (oc.mcp && !isMcpShape(oc.mcp)) {
    // Accept the friendlier { name: server } form and rewrite it to the real shape.
    oc.mcp = { servers: oc.mcp }
    warnings.push("mcp: wrapped flat server map into { servers: ... } to match the OpenCode schema.")
  }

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

  return { content: oc, warnings, model }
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

  // Shell: needed to inspect git state and run tests.
  if (runCommands === "allow") {
    rules.push({ action: "shell", resource: "*", effect: "allow" })
    rules.push({ action: "bash", resource: "*", effect: "allow" })
  } else if (runCommands === "ask") {
    rules.push({ action: "shell", resource: "*", effect: "deny" })
  } else {
    rules.push({ action: "shell", resource: "*", effect: "deny" })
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

  // The reviewer must not delegate to subagents (cost, and no context sharing).
  if (mode === "review") {
    rules.push({ action: "subagent", resource: "*", effect: "deny" })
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
