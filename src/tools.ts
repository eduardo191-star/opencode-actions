/**
 * The tools this bot may use: OpenCode's own, the GitHub ones this package adds,
 * and every tool of every MCP server it connects.
 *
 * The names come from the source, not from memory:
 *
 *   packages/core/src/tool/plugin/*.ts   OpenCode's built-in tools
 *   src/mcp-server.ts                    the GitHub tools this package adds
 *   the shipped MCP packages             `<server>_<tool>` for each one
 *
 * That matters because the permission ruleset is last-match-wins: a tool nobody
 * named falls through to the catch-all deny, and the failure is silent. The
 * agent sees a tool it cannot call and says the work is impossible.
 */

/**
 * OpenCode's own tools.
 *
 * `execute` is Code Mode; `search` and `interrupt` are the session tools. The
 * worktree and artifact tools are listed even though a run rarely uses them:
 * naming them costs nothing, and a repository that enables them should not have
 * to discover the rule that was missing.
 */
export const OPENCODE_TOOLS = [
  "read",
  "glob",
  "grep",
  "list",
  "shell",
  "write",
  "edit",
  "patch",
  "todowrite",
  "question",
  "webfetch",
  "websearch",
  "skill",
  "subagent",
  "task",
  "generate_image",
  "generate_video",
  "cd",
  "machine",
  "search",
  "interrupt",
  "automation",
  "opencode",
  "execute",
  "artifact_create",
  "artifact_read",
  "artifact_update",
  "artifact_delete",
  "worktree_create",
  "worktree_list",
  "worktree_remove",
  "list_mcp_resources",
  "read_mcp_resource",
  "list_mcp_events",
] as const

/** The GitHub tools `src/mcp-server.ts` registers. */
export const GITHUB_TOOLS = [
  "github_comment",
  "github_create_issue",
  "github_create_pull_request",
  "github_create_review",
  "github_get_issue",
  "github_get_pull_request",
  "github_list_files",
  "github_merge_pull_request",
  "github_read_file",
  "github_search_issues",
  "github_update_issue",
  "github_workflow_logs",
  "bot_permissions",
] as const

/** Every tool of every MCP server, by the name its tools are called. */
export const MCP_TOOLS: Record<string, readonly string[]> = {
  filesystem: [
    "filesystem_read_file",
    "filesystem_read_text_file",
    "filesystem_read_media_file",
    "filesystem_read_multiple_files",
    "filesystem_list_directory",
    "filesystem_list_directory_with_sizes",
    "filesystem_directory_tree",
    "filesystem_search_files",
    "filesystem_get_file_info",
    "filesystem_list_allowed_directories",
    // Reading and writing. The server is launched without `--read-only`, so a
    // task that may write can create and edit through it; the writes are also
    // gated below, because a review must not be able to.
    "filesystem_write_file",
    "filesystem_append_file",
    "filesystem_edit_file",
    "filesystem_create_directory",
    "filesystem_move_file",
    "filesystem_copy_file",
  ],
  thinking: ["thinking_sequentialthinking"],
  memory: [
    "memory_create_entities",
    "memory_create_relations",
    "memory_add_observations",
    "memory_delete_entities",
    "memory_delete_observations",
    "memory_delete_relations",
    "memory_read_graph",
    "memory_search_nodes",
    "memory_open_nodes",
  ],
}

/** The tools that change the working tree, whichever surface they came from. */
/**
 * Every tool that changes something the run is not allowed to change in a
 * read-only task.
 *
 * `memory_*` belongs here even though it writes a graph outside the checkout:
 * a review that records observations has left a side effect on the machine, and
 * "the review never wrote anything" is only true when it covers this too. The
 * filesystem server's writers are here for the obvious reason.
 *
 * The list is exhaustive by intent: `test/unit.test.ts` fails if a tool that
 * changes state is missing, so adding a server cannot silently widen what a
 * review can do.
 */
export const WRITE_TOOLS = [
  "write",
  "edit",
  "patch",
  "filesystem_write_file",
  "filesystem_append_file",
  "filesystem_edit_file",
  "filesystem_create_directory",
  "filesystem_move_file",
  "filesystem_copy_file",
  "memory_create_entities",
  "memory_create_relations",
  "memory_add_observations",
  "memory_delete_entities",
  "memory_delete_observations",
  "memory_delete_relations",
] as const

/** Every tool name, so a test can assert none was forgotten. */
export function allToolNames(): string[] {
  return [...new Set<string>([...OPENCODE_TOOLS, ...GITHUB_TOOLS, ...Object.values(MCP_TOOLS).flat()])]
}
