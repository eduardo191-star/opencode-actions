#!/usr/bin/env node
/**
 * Generates schemas/opencode-actions.schema.json.
 *
 * The OpenCode half must stay faithful to upstream, so the generator takes the
 * real `Config.Info` field list from an OpenCode checkout when one is available
 * (vendor/opencode/.opencode-config-keys, or the path in OPENCODE_SCHEMA_SRC) and
 * embeds it as a property whitelist. Without a checkout it falls back to the
 * frozen list below, which is checked into this repository.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs"
import { dirname, join } from "node:path"

const UPSTREAM_KEYS = [
  "$schema",
  "shell",
  "model",
  "default_agent",
  "update",
  "share",
  "enterprise",
  "username",
  "timezone",
  "automations",
  "permissions",
  "policies",
  "agents",
  "snapshots",
  "watcher",
  "formatter",
  "lsp",
  "media",
  "tool_output",
  "mcp",
  "compaction",
  "commands",
  "websearch",
  "plugins",
  "worktree",
  "warming",
  "providers",
  "experimental",
]

// Agent prompt text is owned by OpenCode. The bot drops these keys before the
// config reaches the runtime, so they are not part of the documented surface.
const DROPPED_KEYS = new Set(["instructions", "references", "skills"])

const source = process.env.OPENCODE_SCHEMA_SRC
let keys = [...UPSTREAM_KEYS].sort()
if (source && existsSync(source)) {
  const found = [...readFileSync(source, "utf8").matchAll(/^ {2}([a-z_$]+):/gm)].map((match) => match[1])
  const known = found.filter(
    (key) => !DROPPED_KEYS.has(key) && !["identifier", "info", "path", "schema", "type"].includes(key),
  )
  // Order is always sorted so regenerating with or without an OpenCode
  // checkout produces byte-identical output, and CI can diff it.
  keys = [...new Set([...UPSTREAM_KEYS, ...known])].filter((key) => !DROPPED_KEYS.has(key)).sort()
}

const severity = ["info", "low", "medium", "high", "critical"]
const gate = ["allow", "ask", "deny"]

const schema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://github.com/eduardo191-star/opencode-actions/schemas/opencode-actions.schema.json",
  title: "opencode-actions configuration",
  description:
    "GitHub bot configuration for OpenCode. The `bot` block controls GitHub behaviour; the `opencode` block is forwarded verbatim to OpenCode.",
  type: "object",
  required: ["version"],
  additionalProperties: false,
  properties: {
    $schema: { type: "string" },
    version: { const: 1 },
    bot: { $ref: "#/$defs/bot" },
    opencode: {
      type: "object",
      description:
        "OpenCode configuration, forwarded without translation. Any field accepted by OpenCode is accepted here.",
      properties: Object.fromEntries(
        keys.map((key) => [
          key,
          {
            description: `Forwarded to OpenCode as \`${key}\`.`,
          },
        ]),
      ),
      additionalProperties: true,
    },
  },
  $defs: {
    gate: { type: "string", enum: gate },
    bot: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", description: "Display name in comments and commits." },
        emoji: { type: "string" },
        base_branch: { type: "string" },
        write: { type: "boolean", description: "Master switch for write operations." },
        protected_branches: { type: "array", items: { type: "string" } },
        templates: {
          type: "object",
          properties: { header: { type: "string" }, footer: { type: "string" } },
          additionalProperties: false,
        },
        commit_trailer: { type: "string" },
        pre_commit_checks: { type: "array", items: { type: "string" } },
        ci_on_bot_commits: { type: "boolean" },
        labels: { type: "array", items: { type: "string" } },
        features: {
          type: "object",
          additionalProperties: false,
          properties: {
            pull_request_review: { type: "boolean" },
            commit_review: { type: "boolean" },
            issues: { type: "boolean" },
            comment_commands: { type: "boolean" },
            workflow_autofix: { type: "boolean" },
            summary: { type: "boolean" },
            live_log: { type: "boolean" },
            review_comments: { type: "boolean" },
            describe: { type: "boolean" },
          },
        },
        permissions: {
          type: "object",
          description: "GitHub capabilities. Distinct from OpenCode's tool permission ruleset.",
          additionalProperties: false,
          properties: Object.fromEntries(
            [
              "push_default_branch",
              "push_pr_branch",
              "manage_branches",
              "manage_issues",
              "manage_pull_requests",
              "merge_pull_requests",
              "merge_protected",
              "edit_workflows",
              "run_commands",
              "read_secrets",
              "manage_repository",
              "comment",
              "force_push",
            ].map((key) => [key, { $ref: "#/$defs/gate" }]),
          ),
        },
        model: {
          type: "object",
          additionalProperties: false,
          properties: {
            id: { type: "string", description: "provider/model or provider/model#variant" },
            reasoning: { type: "string", enum: ["minimal", "low", "medium", "high", "max"] },
            fallback: { type: "array", items: { type: "string" } },
            tasks: {
              type: "object",
              additionalProperties: false,
              properties: {
                review: { type: "string" },
                issues: { type: "string" },
                autofix: { type: "string" },
                commands: { type: "string" },
                describe: { type: "string" },
                implement: { type: "string" },
              },
            },
          },
        },
        review: {
          type: "object",
          additionalProperties: false,
          properties: {
            include: { type: "array", items: { type: "string" } },
            exclude: { type: "array", items: { type: "string" } },
            on_findings: {
              type: "string",
              enum: ["off", "comment", "request_changes", "comment_and_request_changes", "approve"],
              default: "comment",
              description: "Default is comment: the review posts suggestions the author can accept.",
            },
            approve_when_clean: { type: "boolean", default: false },
            min_severity: { type: "string", enum: severity, default: "low" },
            max_comments: { type: "integer", minimum: 0 },
            suggestions: { type: "boolean", default: true },
            max_file_kb: { type: "integer", minimum: 1 },
            max_diff_kb: { type: "integer", minimum: 1 },
            ignore_titles: { type: "array", items: { type: "string" } },
            skip_labels: { type: "array", items: { type: "string" } },
            require_labels: { type: "array", items: { type: "string" } },
            draft: { type: "boolean", default: false },
          },
        },
        autofix: {
          type: "object",
          additionalProperties: false,
          properties: {
            on_failure: { type: "boolean" },
            max_files: { type: "integer", minimum: 1 },
            open_pr: { type: "boolean" },
            branch_prefix: { type: "string" },
            workflows: { type: "array", items: { type: "string" } },
            ignore_workflows: { type: "array", items: { type: "string" } },
            rerun: { type: "boolean" },
          },
        },
        commands: {
          type: "object",
          additionalProperties: false,
          properties: {
            prefix: { type: "string", default: "/bot" },
            enabled: { type: "array", items: { type: "string" } },
            allow_users: { type: "array", items: { type: "string" } },
            allow_teams: { type: "array", items: { type: "string" } },
            admins: { type: "array", items: { type: "string" } },
            min_permission: { type: "string", enum: ["read", "triage", "write", "maintain", "admin"] },
          },
        },
        secrets: {
          type: "object",
          additionalProperties: false,
          properties: {
            env: {
              type: "object",
              description: "Environment variable name -> GitHub secret name.",
              additionalProperties: { type: "string" },
            },
            providers: {
              type: "object",
              additionalProperties: {
                type: "object",
                additionalProperties: false,
                properties: {
                  method: { type: "string" },
                  token_env: { type: "string" },
                  answers: { type: "object", additionalProperties: { type: "string" } },
                },
              },
            },
          },
        },
        describe: {
          type: "object",
          additionalProperties: false,
          properties: {
            on_open: { type: "boolean" },
          },
        },
      },
    },
  },
}

const target = join(process.cwd(), "schemas", "opencode-actions.schema.json")
mkdirSync(dirname(target), { recursive: true })
writeFileSync(target, JSON.stringify(schema, null, 2) + "\n")
process.stdout.write(`wrote ${target} (${keys.length} opencode keys)\n`)
