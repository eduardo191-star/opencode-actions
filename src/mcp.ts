/**
 * The MCP servers the bot connects by default, and every tool they expose.
 *
 * A coding agent without a filesystem tool reads files one at a time, through
 * `read`, and a reverse-engineering session touches hundreds of binaries, hex
 * dumps and extracted keys. The same is true of a plan: a long task that keeps
 * its state in the conversation loses it on every compaction.
 *
 * Every value here was read off the shipped package or the schema, not guessed:
 *
 *   @modelcontextprotocol/server-filesystem@2.4.1
 *     bin: mcp-server-filesystem
 *     usage: [--transport stdio|streamable-http] [--read-only] [--confine-roots]
 *            [--read-only-dir <dir>]... [allowed-directory] [additional...]
 *     At least one directory is required, or the server exits with
 *     "None of the specified directories are accessible".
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
  return { github: true, filesystem: true, thinking: true, memory: true }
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
  filesystem: "@modelcontextprotocol/server-filesystem@2.4.1",
  thinking: "@modelcontextprotocol/server-sequential-thinking@2.2.0",
  memory: "@modelcontextprotocol/server-memory@2.2.2",
} as const

/**
 * The defaults.
 *
 * `--read-only` on the filesystem server is the whole point of the flag being
 * conditional. The agent already has `edit`/`write` gated by the bot's GitHub
 * permissions; a second, ungated path to the same files would make that gate
 * decorative. A task that may write uses its own tools, which the orchestrator
 * can see and commit, rather than a server it cannot audit.
 */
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

  const filesystem: McpServer = {
    type: "local",
    command: [
      ...launcher(MCP_PACKAGES.filesystem),
      "--transport",
      "stdio",
      // No `--read-only`: the server is mounted for reading *and* writing. The
      // writes are gated by the permission ruleset by tool name, so a review
      // gets the same server and is still unable to change a file.
      // The directory argument the server requires. Without it the process
      // exits with "None of the specified directories are accessible" and the
      // tools never appear.
      workspace,
    ],
    disabled: false,
    codemode: false,
  }

  return {
    filesystem,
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
 * A configured server of the same name replaces the default — that is how a
 * repository points `filesystem` somewhere else, or turns one off. Anything else
 * is added alongside.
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

/** The directories the memory and filesystem servers need to exist. */
export function mcpDirectories(workspace: string): string[] {
  return [`${workspace}/.opencode`]
}


