/**
 * Configuration schema for opencode-actions.
 *
 * Design: the bot configuration has two clearly separated layers.
 *
 *   1. `opencode` — a *verbatim passthrough* of the OpenCode configuration schema
 *      (packages/schema/src/config.ts). Every field that OpenCode accepts is accepted
 *      here and forwarded to OPENCODE_CONFIG_CONTENT without translation:
 *      model, default_agent, shell, permissions (a ruleset, not a map), policies,
 *      agents, mcp { timeout, servers }, plugins, providers, skills, commands,
 *      instructions, references, formatter, lsp, compaction, watcher, tool_output,
 *      media, websearch, worktree, warming, snapshots, share, automations, experimental.
 *
 *   2. `bot` — how the bot behaves on GitHub: which events it handles, which GitHub
 *      actions it may perform, how reviews are posted. Its GitHub permissions are a
 *      separate `permissions` block *inside* `bot`, never confused with the
 *      OpenCode ruleset above.
 *
 * JSON schema: schemas/opencode-actions.schema.json
 */

// ---------------------------------------------------------------- GitHub layer

/** GitHub-side capability. Distinct from OpenCode's tool permission ruleset. */
export type GitHubPermission = "allow" | "ask" | "deny"

export interface BotPermissions {
  /** Push commits onto the default branch. */
  push_default_branch?: GitHubPermission
  /** Push commits onto the PR head branch. */
  push_pr_branch?: GitHubPermission
  /** Create, update and delete branches. */
  manage_branches?: GitHubPermission
  /** Create, edit, close and reopen issues. */
  manage_issues?: GitHubPermission
  /** Create, edit and close pull requests. */
  manage_pull_requests?: GitHubPermission
  /** Merge pull requests. */
  merge_pull_requests?: GitHubPermission
  /** Merge into a branch matching `protected_branches`. */
  merge_protected?: GitHubPermission
  /** Edit files under `.github/workflows/`. */
  edit_workflows?: GitHubPermission
  /** Run repository commands (tests, linters) inside the checkout. */
  run_commands?: GitHubPermission
  /** Read secrets declared in `secrets.env`. */
  read_secrets?: GitHubPermission
  /** Create, edit and delete labels, milestones and releases. */
  manage_repository?: GitHubPermission
  /** Post comments and reviews. */
  comment?: GitHubPermission
  /** Force-push an existing branch. */
  force_push?: GitHubPermission
}

export interface FeatureToggles {
  /** Review pull requests when opened, reopened or updated. */
  pull_request_review?: boolean
  /** Post a review summary when commits land on a branch. */
  commit_review?: boolean
  /** Triage, answer and implement issues. */
  issues?: boolean
  /** React to `/<prefix>` commands in issue and review comments. */
  comment_commands?: boolean
  /** Diagnose failed workflow runs and open a fix. */
  workflow_autofix?: boolean
  /** Post a metrics summary (model, cost, tokens, duration). */
  summary?: boolean
  /** Stream the agent transcript to the Actions log as a TUI-like block. */
  live_log?: boolean
  /** Answer review comments (reply in-thread and fix on request). */
  review_comments?: boolean
  /** Rewrite PR descriptions from the diff. */
  describe?: boolean
}

export interface ModelConfig {
  /** "provider/model" or "provider/model#variant". Forwarded as `model`. */
  id?: string
  /** Reasoning effort hint applied through the model variant. */
  reasoning?: "minimal" | "low" | "medium" | "high" | "max"
  /** Models tried in order when the primary fails. */
  fallback?: string[]
  /** Per-task model overrides. */
  tasks?: {
    review?: string
    issues?: string
    autofix?: string
    commands?: string
    describe?: string
    implement?: string
  }
}

export interface ReviewConfig {
  /** Glob patterns to review. Empty reviews everything. */
  include?: string[]
  /** Glob patterns to skip. */
  exclude?: string[]
  /** What to do when findings exist. Default: comment only. */
  on_findings?: "off" | "comment" | "request_changes" | "comment_and_request_changes" | "approve"
  /** Approve instead of commenting when there are no findings. Default: false (always comment). */
  approve_when_clean?: boolean
  /** Lowest severity that gets reported. */
  min_severity?: "info" | "low" | "medium" | "high" | "critical"
  /** Maximum inline comments. */
  max_comments?: number
  /** Allow ```suggestion blocks the author can commit with one click. */
  suggestions?: boolean
  /** Skip files larger than this. */
  max_file_kb?: number
  /** Skip diffs larger than this. */
  max_diff_kb?: number
  /** Ignore PRs whose title matches these patterns (e.g. `^chore\\(deps\\)`). */
  ignore_titles?: string[]
  /** Labels that skip review entirely. */
  skip_labels?: string[]
  /** Require these labels before reviewing. */
  require_labels?: string[]
  /** Additional reviewer instructions merged with the built-in reviewer. */
  instructions?: string
  /** Comment on drafts. */
  draft?: boolean
}

export interface AutofixConfig {
  /** Watch workflow_run failures. */
  on_failure?: boolean
  /** Maximum files the fix may touch. */
  max_files?: number
  /** Open a PR instead of pushing to the failing branch. */
  open_pr?: boolean
  /** Branch name prefix for autofix PRs. */
  branch_prefix?: string
  /** Only handle these workflow files (globs). */
  workflows?: string[]
  /** Workflows never touched. */
  ignore_workflows?: string[]
  /** Retry the run after the fix is pushed. */
  rerun?: boolean
}

export interface CommandsConfig {
  /** Trigger prefix, e.g. "/bot". */
  prefix?: string
  /** Enabled command names. */
  enabled?: string[]
  /** Accounts allowed to run commands. */
  allow_users?: string[]
  /** Teams allowed to run commands, "org/team". */
  allow_teams?: string[]
  /** Accounts that bypass every check. */
  admins?: string[]
  /** Minimum repo permission for anyone else. */
  min_permission?: "read" | "triage" | "write" | "maintain" | "admin"
}

export interface SecretsConfig {
  /** Environment variable -> GitHub secret name. Exported before the run. */
  env?: Record<string, string>
  /** Provider credentials written with `opencode auth login`. */
  providers?: Record<
    string,
    {
      method?: string
      /** Environment variable holding the key. */
      token_env?: string
      /** Non-secret answers passed to the login form. */
      answers?: Record<string, string>
    }
  >
}

export interface DescribeConfig {
  /** Rewrite the body on open. */
  on_open?: boolean
  /** Sections the bot must produce. */
  sections?: string[]
}

/** GitHub-side behaviour. Never forwarded to OpenCode. */
export interface BotLayer {
  /** Display name used in comments and commit trailers, and the `@mention`. */
  name?: string
  /** Extra `@handles` the bot answers to, e.g. the app slug and a short form. */
  aliases?: string[]
  /** Emoji used in the comment header. */
  emoji?: string
  /** Base branch for autofix PRs and issue implementations. */
  base_branch?: string
  /** Prefix for the branch that carries an issue implementation. */
  work_branch_prefix?: string
  /** Master switch for any write operation. */
  write?: boolean
  /** Branches that count as protected for `merge_protected`. */
  protected_branches?: string[]
  /** Comment header/footer templates. `{name}` and `{emoji}` are substituted. */
  templates?: { header?: string; footer?: string }
  features?: FeatureToggles
  /** GitHub capabilities. */
  permissions?: BotPermissions
  model?: ModelConfig
  review?: ReviewConfig
  autofix?: AutofixConfig
  commands?: CommandsConfig
  secrets?: SecretsConfig
  describe?: DescribeConfig
  /** Labels the bot may create or apply. */
  labels?: string[]
  /** Commit trailer, e.g. "Co-authored-by: opencode <bot@example.com>". */
  commit_trailer?: string
  /** Run this command list in a scratch branch before pushing anything. */
  pre_commit_checks?: string[]
  /**
   * Extra standing instructions appended to every agent's system prompt.
   *
   * The generated prompt already says the agent is a senior engineer with a
   * shell. This is where a repository adds its own rules — "this firmware tree is
   * ARMv8, use aarch64-linux-gnu-objdump" — without disabling what the bot
   * already knows about itself.
   */
  system_prompt?: string
  /**
   * Run a task as a different agent than the generated one.
   *
   * The generated agents are the built-in `build` agent with a narrower tool set.
   * A repository that wants the full coding agent for `implement` — or a
   * hand-written agent of its own, defined under `opencode.agents` — names it
   * here. The tool permissions are still the task's, so naming an agent does not
   * grant it anything the bot's GitHub permissions do not allow.
   *
   *     task_agents:
   *       implement: build
   *       review: opencode-review
   */
  task_agents?: Partial<Record<"review" | "issues" | "autofix" | "commands" | "describe" | "implement", string>>
  /**
   * Let the repository's own workflows run for commits the bot makes.
   *
   * Off by default, because a bot commit is not a person asking for CI: every
   * branch it opens would start the repository's builds, and the run list would
   * fill with jobs nobody requested. Turn it on when the bot's changes must be
   * validated by the project's own pipeline before anyone looks at them.
   */
  ci_on_bot_commits?: boolean
}

// -------------------------------------------------------------- OpenCode layer

/**
 * The OpenCode configuration, passed through unchanged.
 *
 * This mirrors packages/schema/src/config.ts exactly. Fields are typed loosely on
 * purpose: OpenCode validates them itself, and new upstream fields must not be
 * rejected by the bot. The JSON schema documents the known shape.
 */
export interface OpencodeLayer {
  $schema?: string
  shell?: string
  /** "provider/model" or "provider/model#variant". */
  model?: string | { providerID: string; model: string; variant?: string }
  default_agent?: string
  update?: "disable" | "notify" | "auto"
  share?: "manual" | "auto" | "disabled"
  enterprise?: { url?: string }
  username?: string
  timezone?: string
  automations?: boolean
  /** Ordered tool permission rules: [{ action, resource, effect }]. */
  permissions?: { action: string; resource: string; effect: "allow" | "deny" | "ask" }[]
  /** Ordered access policies. */
  policies?: { action: string; resource: string; effect: "allow" | "deny" }[]
  /** Named agents. */
  agents?: Record<string, Record<string, unknown>>
  snapshots?: boolean
  watcher?: { ignore?: string[] }
  formatter?: boolean | Record<string, Record<string, unknown>>
  lsp?: boolean | Record<string, Record<string, unknown>>
  media?: { image?: { auto_resize?: boolean; max_width?: number; max_height?: number } }
  tool_output?: { max_lines?: number; max_bytes?: number }
  /** MCP servers. Shaped as { timeout?, servers: { name: ServerConfig } }. */
  mcp?: { timeout?: Record<string, number>; servers?: Record<string, Record<string, unknown>> }
  compaction?: {
    auto?: boolean
    background?: boolean
    keep?: { tokens?: number }
    buffer?: string | number
  }
  skills?: string[]
  commands?: Record<string, Record<string, unknown>>
  instructions?: string[]
  references?: Record<string, unknown>
  websearch?: false | { provider?: string } & Record<string, unknown>
  /** Strings or { package, options }. */
  plugins?: (string | { package: string; options?: Record<string, unknown> })[]
  worktree?: { directory?: string } & Record<string, unknown>
  warming?: boolean | Record<string, unknown>
  providers?: Record<string, Record<string, unknown>>
  experimental?: Record<string, unknown>
}

export interface BotConfig {
  version: 1
  /** GitHub-side behaviour. */
  bot?: BotLayer
  /** OpenCode configuration, forwarded verbatim. */
  opencode?: OpencodeLayer
}

// ------------------------------------------------------------------ defaults

export const DEFAULT_CONFIG: BotConfig = {
  version: 1,
  bot: {
    name: "opencode",
    emoji: "🤖",
    // Deliberately absent: the base is the repository's own default branch, read
    // from GitHub. Defaulting to "main" here made every repository whose default
    // is "master" fail with a 404 on a ref that does not exist.
    // base_branch: "main",
    write: true,
    ci_on_bot_commits: false,
    protected_branches: ["main", "master", "release/*"],
    features: {
      pull_request_review: true,
      commit_review: false,
      issues: true,
      comment_commands: true,
      workflow_autofix: false,
      summary: true,
      live_log: true,
      review_comments: true,
      describe: false,
    },
    permissions: {
      push_default_branch: "deny",
      push_pr_branch: "allow",
      manage_branches: "allow",
      manage_issues: "allow",
      manage_pull_requests: "allow",
      merge_pull_requests: "ask",
      merge_protected: "deny",
      edit_workflows: "ask",
      run_commands: "allow",
      read_secrets: "deny",
      manage_repository: "ask",
      comment: "allow",
      force_push: "deny",
    },
    model: {
      id: "opencode/big-pickle",
      reasoning: "medium",
    },
    review: {
      on_findings: "comment",
      approve_when_clean: false,
      min_severity: "low",
      max_comments: 25,
      suggestions: true,
      max_file_kb: 512,
      max_diff_kb: 256,
      draft: false,
    },
    autofix: {
      on_failure: true,
      max_files: 10,
      open_pr: true,
      branch_prefix: "opencode/autofix-",
      rerun: false,
    },
    commands: {
      prefix: "/bot",
      enabled: [
        "review",
        "fix",
        "explain",
        "test",
        "docs",
        "describe",
        "triage",
        "answer",
        "merge",
        "close",
        "reopen",
        "label",
        "assign",
        "implement",
        "help",
        "stop",
      ],
      allow_users: [],
      allow_teams: [],
      admins: [],
      min_permission: "write",
    },
    secrets: {
      env: {},
      providers: {},
    },
    describe: {
      on_open: false,
      sections: ["What changed", "Why", "How to test", "Risk"],
    },
  },
  opencode: {
    update: "disable",
    share: "disabled",
    snapshots: true,
    // A bot must never be interrupted by an interactive prompt in CI.
    agents: {
      "opencode-bot": {
        description: "Autonomous GitHub bot agent.",
        mode: "primary",
      },
    },
  },
}

/** Convenience accessors used across the codebase. */
export function bot(config: BotConfig): BotLayer {
  return config.bot ?? {}
}

export function feature(config: BotConfig, key: keyof FeatureToggles): boolean {
  return config.bot?.features?.[key] === true
}

export function permission(config: BotConfig, key: keyof BotPermissions): GitHubPermission {
  return config.bot?.permissions?.[key] ?? "deny"
}

/** A command parsed from a comment or dispatch input. */
export interface CommandInvocation {
  command: string
  args: string[]
  raw: string
  actor: string
  source: "issue_comment" | "pull_request_review_comment" | "pull_request_review" | "workflow_dispatch"
}
