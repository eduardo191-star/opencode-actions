/**
 * The MCP servers the bot connects by default.
 *
 * A coding agent without a filesystem tool reads files one at a time, through
 * `read`, and a reverse-engineering session touches hundreds of binaries, hex
 * dumps and extracted keys. The same is true of a plan: a long task that keeps
 * its state in the conversation loses it on every compaction.
 *
 * Every value here was read off the shipped package, not guessed:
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
 *     bin: mcp-server-memory — MEMORY_FILE_PATH for the graph file. Without it
 *     the graph lives in `node_modules/…/dist/memory.jsonl`, which an npx cache
 *     clear deletes.
 *
 * The tools that matter for permissions, from `server-filesystem`:
 * `read_file`, `read_text_file`, `read_media_file`, `read_multiple_files`,
 * `write_file`, `append_file`, `edit_file`, `create_directory`, `move_file`,
 * `copy_file`, `search_files`, `directory_tree`, `list_directory`.
 *
 * That list is why this server is mounted for *reading only* unless the task
 * may write. `filesystem_write_file` is an edit that does not go through the
 * `edit` tool, so it is not covered by the `edit` permission rule; the only
 * reliable gate is the server's own `--read-only` flag. A reviewer needs the
 * tree and batch reads, not a second way to modify the checkout.
 */

export interface McpServer {
  type: "local"
  command: string[]
  enabled?: boolean
  environment?: Record<string, string>
  /** List the tools directly instead of routing them through Code Mode. */
  codemode?: boolean
  timeout?: number
}

/**
 * The names the default servers register under.
 *
 * The permission action for one of their tools is `<server>_<tool>`, so these
 * are also the prefixes the rules use.
 */
export function defaultMcpServerNames(): Record<string, true> {
  return { github: true, filesystem: true, thinking: true, memory: true }
}

/**
 * The defaults.
 *
 * `--read-only` on the filesystem server is the whole point. The agent already
 * has `edit`/`write` gated by the bot's GitHub permissions; a second, ungated
 * path to the same files would make that gate decorative. A task that may write
 * edits through its own tools, which the orchestrator can see and commit, rather
 * than through a server it cannot audit.
 */
export function defaultMcpServers(
  workspace: string,
  options: { readOnlyFilesystem?: boolean } = {},
): Record<string, McpServer> {
  const filesystem: McpServer = {
    type: "local",
    command: [
      "npx",
      "-y",
      "@modelcontextprotocol/server-filesystem@2.4.1",
      "--transport",
      "stdio",
      ...(options.readOnlyFilesystem === false ? [] : ["--read-only"]),
      workspace,
    ],
    enabled: true,
    // A direct tool list, not Code Mode: the point of this server is that the
    // model can call `filesystem_read_multiple_files` without writing a program
    // to call it.
    codemode: false,
  }

  const memoryDir = `${workspace}/.opencode`

  return {
    filesystem,
    thinking: {
      type: "local",
      command: ["npx", "-y", "@modelcontextprotocol/server-sequential-thinking@2.2.0"],
      enabled: true,
      codemode: false,
    },
    memory: {
      type: "local",
      command: ["npx", "-y", "@modelcontextprotocol/server-memory@2.2.2"],
      enabled: true,
      codemode: false,
      environment: {
        // Absolute, and in a directory the step creates. A path under the
        // package lands inside `node_modules`, where the server itself warns the
        // graph can be deleted by an update or an npx cache clear.
        MEMORY_FILE_PATH: `${memoryDir}/memory.jsonl`,
      },
    },
  }
}

/**
 * Merge the defaults with whatever the configuration asked for.
 *
 * A configured server of the same name replaces the default — that is how a
 * repository points `filesystem` somewhere else, or turns one off with
 * `enabled: false`. Anything else is added alongside.
 */
export function mergeMcpServers(
  configured: Record<string, unknown> | undefined,
  workspace: string,
  options: { readOnlyFilesystem?: boolean } = {},
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...defaultMcpServers(workspace, options) }
  for (const [name, server] of Object.entries(configured ?? {})) {
    const value = server as Record<string, unknown> | null
    if (value === null || value?.enabled === false) {
      merged[name] = { ...(value ?? {}), enabled: false }
      continue
    }
    // A configured server with a command is a complete definition; one without
    // is an override of the default.
    const base = (merged[name] as Record<string, unknown> | undefined) ?? {}
    merged[name] = { ...base, ...value }
  }
  return merged
}

/**
 * The directories the memory server needs to exist before it starts.
 *
 * Its file path resolves to an absolute path and the server does not create the
 * parent, so a step in the action makes it. Returned rather than created here to
 * keep this module free of side effects.
 */
export function mcpDirectories(workspace: string): string[] {
  return [`${workspace}/.opencode`]
}
