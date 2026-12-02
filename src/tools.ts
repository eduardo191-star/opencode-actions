/**
 * The tools this bot may use: OpenCode's own and every tool of the MCP servers
 * it connects. There is no GitHub tool surface: the bot reaches GitHub through
 * its own API client, and a tool that could touch another branch has no place
 * in a run that owns one branch.
 *
 * The names come from the source, not from memory:
 *
 *   packages/core/src/tool/plugin/*.ts   OpenCode's built-in tools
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

/** Every tool of every MCP server, by the name its tools are called. */
export const MCP_TOOLS: Record<string, readonly string[]> = {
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
 * "the review never wrote anything" is only true when it covers this too.
 *
 * The list is exhaustive by intent: `test/unit.test.ts` fails if a tool that
 * changes state is missing, so adding a server cannot silently widen what a
 * review can do.
 */
export const WRITE_TOOLS = [
  "write",
  "edit",
  "patch",
  "memory_create_entities",
  "memory_create_relations",
  "memory_add_observations",
  "memory_delete_entities",
  "memory_delete_observations",
  "memory_delete_relations",
] as const

/** Every tool name, so a test can assert none was forgotten. */
export function allToolNames(): string[] {
  return [...new Set<string>([...OPENCODE_TOOLS, ...Object.values(MCP_TOOLS).flat()])]
}
