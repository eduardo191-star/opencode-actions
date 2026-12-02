/**
 * The MCP servers the bot connects by default.
 *
 * A long task that keeps its state in the conversation loses it on every
 * compaction, so the reasoning scratchpad and the memory file stay.
 *
 * There is no GitHub server and no filesystem server. Both could reach beyond
 * the work branch — the GitHub one through the API, the filesystem one through a
 * second, ungated route to the checkout — and a run must not read or change
 * another issue's branch. The agent uses the tools this package gates for it.
 *
 * Every value here was read off the shipped package or the schema, not guessed:
 *
 *   @modelcontextprotocol/server-sequential-thinking@2.2.0
 *     bin: mcp-server-sequential-thinking — no arguments.
 *
 *   @modelcontextprotocol/server-memory@2.2.2
 *     bin: mcp-server-memory — MEMORY_FILE_PATH for the graph file, which it
 *     does not create the parent of.
 *
 * The field that turns a server off is `disabled`, from `Mcp.LocalConfig` in
 * packages/schema/src/mcp.ts. There is no `enabled`, and writing one is silently
 * ignored — which reads as a server that refuses to start.
 */

export interface McpServer {
  type: "local"
  command: string[]
  disabled?: boolean
  environment?: Record<string, string>
  /** List the tools directly instead of routing them through Code Mode. */
  codemode?: boolean
  cwd?: string
}

/**
 * The tools each default server registers.
 *
 * The permission rules name them one by one. A `<server>_*` wildcard is shorter
 * and was wrong the first time: the ruleset is last-match-wins, so a wildcard
 * that arrives before the catch-all is fine, but one that never arrives at all
 * because the server was named differently is invisible. Enumerating them makes
 * a typo loud at test time instead of silent at run time.
 */
/** The names the default servers register under. */
export function defaultMcpServerNames(): Record<string, true> {
  return { thinking: true, memory: true }
}

/**
 * The npm packages the action installs before the run.
 *
 * Installed once in the workflow, not by `npx` at every start: an `npx -y` in
 * the command means a cold download the first time the agent calls a tool,
 * which can take longer than the MCP startup timeout and shows up as a server
 * that "failed to connect".
 */
export const MCP_PACKAGES = {
  thinking: "@modelcontextprotocol/server-sequential-thinking@2.2.0",
  memory: "@modelcontextprotocol/server-memory@2.2.2",
} as const

/** The defaults: a reasoning scratchpad and a memory file, nothing else. */
export function defaultMcpServers(
  workspace: string,
  options: { installed?: boolean; stateDir?: string } = {},
): Record<string, McpServer> {
  // When the packages are preinstalled, run the binary from disk. Otherwise fall
  // back to `npx -y`, which works but downloads on first tool call — often
  // slower than the MCP startup timeout, and it looks like a server that failed
  // to connect.
  // The installed path is the package name without its version: `node_modules`
  // holds `@scope/name`, never `@scope/name@1.2.3`.
  // The step that installs them exports the directory. It lives outside the
  // checkout, so nothing it holds can end up in a commit.
  const stateDir = options.stateDir ?? process.env.OPENCODE_MCP_DIR ?? `${workspace}/.opencode`
  const launcher = (pkg: string): string[] =>
    options.installed === false
      ? ["npx", "-y", pkg]
      : ["node", `${stateDir}/node_modules/${pkg.replace(/@[0-9][^/]*$/, "")}/dist/index.js`]

  return {
    thinking: {
      type: "local",
      command: launcher(MCP_PACKAGES.thinking),
      disabled: false,
      codemode: false,
    },
    memory: {
      type: "local",
      command: launcher(MCP_PACKAGES.memory),
      disabled: false,
      codemode: false,
      environment: {
        // Absolute, in a directory the action creates. A path under the package
        // lands inside node_modules, which the server itself warns an update or
        // an npx cache clear will delete.
        MEMORY_FILE_PATH: `${stateDir}/memory.jsonl`,
      },
    },
  }
}

/**
 * Merge the defaults with whatever the configuration asked for.
 *
 * A configured server of the same name replaces the default, and anything else
 * is added alongside. The GitHub and filesystem servers are removed afterwards
 * in `compileConfig`: they can reach another branch, and a run only works on its
 * own.
 */
export function mergeMcpServers(
  configured: Record<string, unknown> | undefined,
  workspace: string,
  options: { installed?: boolean; stateDir?: string } = {},
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...defaultMcpServers(workspace, options) }
  for (const [name, server] of Object.entries(configured ?? {})) {
    const value = server as Record<string, unknown> | null
    if (value === null || value?.disabled === true || (value as any)?.enabled === false) {
      // Normalise the V1 spelling to the field the schema reads.
      merged[name] = { ...(value ?? {}), disabled: true }
      continue
    }
    const base = (merged[name] as Record<string, unknown> | undefined) ?? {}
    merged[name] = { ...base, ...value }
  }
  return merged
}

/** The directories the memory server needs to exist. */
export function mcpDirectories(workspace: string): string[] {
  return [`${workspace}/.opencode`]
}


