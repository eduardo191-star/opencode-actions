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
export {};
