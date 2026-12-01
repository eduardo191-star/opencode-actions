#!/usr/bin/env node
/**
 * MCP server that exposes GitHub operations to the OpenCode agent.
 *
 * OpenCode launches this over stdio. The server implements the Model Context
 * Protocol by hand (JSON-RPC 2.0 framed by newlines) so the package has no
 * runtime dependencies.
 *
 * Every tool re-checks the bot configuration before acting, so a tool cannot
 * bypass `bot.permissions` even if the agent decides to call it directly.
 */
import { createInterface } from "node:readline"
import { GitHub, repoFromEnv, tokenFromEnv, type RepoRef } from "./github.js"
import { bot, permission, type BotConfig } from "./config.js"
import { parseConfigText, mergeConfig } from "./loader.js"
import { DEFAULT_CONFIG } from "./config.js"

interface Tool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  handler(args: Record<string, any>, ctx: McpContext): Promise<unknown>
}

interface McpContext {
  github: GitHub
  repo: RepoRef
  config: BotConfig
}

const TOOLS: Tool[] = [
  {
    name: "github_get_pull_request",
    description: "Read a pull request: title, body, branches, stats and the list of changed files with their patches.",
    inputSchema: {
      type: "object",
      properties: { number: { type: "number", description: "Pull request number" } },
      required: ["number"],
    },
    async handler({ number }, { github, repo, config }) {
      const pull = await github.getPull(repo, number)
      const files = await github.listPullFiles(repo, number)
      const review = bot(config).review ?? {}
      const maxKb = (review.max_diff_kb ?? 256) * 1024
      return {
        number: pull.number,
        title: pull.title,
        body: pull.body,
        base: pull.base.ref,
        head: pull.head.ref,
        draft: pull.draft,
        changedFiles: files.map((file) => ({
          filename: file.filename,
          status: file.status,
          additions: file.additions,
          deletions: file.deletions,
        })),
        patch: files
          .filter((file) => file.patch)
          .map((file) => `--- ${file.filename}\n${file.patch}`)
          .join("\n")
          .slice(0, maxKb),
      }
    },
  },
  {
    name: "github_get_issue",
    description: "Read an issue with its labels and recent comments.",
    inputSchema: {
      type: "object",
      properties: {
        number: { type: "number" },
        comments: { type: "boolean", description: "Include recent comments" },
      },
      required: ["number"],
    },
    async handler({ number, comments }, { github, repo }) {
      const issue = await github.getIssue(repo, number)
      let discussion: string[] = []
      if (comments) {
        const list = await github.paginate<{ user: { login: string }; body: string }>(
          `/repos/${repo.owner}/${repo.repo}/issues/${number}/comments?per_page=100`,
          2,
        )
        discussion = list.slice(-20).map((c) => `@${c.user.login}: ${c.body}`)
      }
      return { number: issue.number, title: issue.title, body: issue.body, state: issue.state, labels: issue.labels.map((l) => l.name), discussion }
    },
  },
  {
    name: "github_comment",
    description: "Post a comment on an issue or pull request. Respects bot.permissions.comment.",
    inputSchema: {
      type: "object",
      properties: {
        number: { type: "number" },
        body: { type: "string", description: "Markdown body" },
      },
      required: ["number", "body"],
    },
    async handler({ number, body }, { github, repo, config }) {
      deny(config, "comment")
      const result = await github.comment(repo, number, body)
      return { posted: true, id: (result as any)?.id }
    },
  },
  {
    name: "github_create_review",
    description:
      "Create a pull request review. Inline comments must target lines present in the diff. Respects review permissions.",
    inputSchema: {
      type: "object",
      properties: {
        number: { type: "number" },
        body: { type: "string" },
        event: { type: "string", enum: ["COMMENT", "APPROVE", "REQUEST_CHANGES"] },
        comments: {
          type: "array",
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              line: { type: "number" },
              side: { type: "string", enum: ["LEFT", "RIGHT"] },
              body: { type: "string" },
            },
            required: ["path", "line", "body"],
          },
        },
      },
      required: ["number", "body"],
    },
    async handler({ number, body, event, comments }, { github, repo, config }) {
      deny(config, "comment")
      return github.createReview(repo, number, { body, event: event ?? "COMMENT", comments })
    },
  },
  {
    name: "github_create_issue",
    description: "Open an issue. Respects bot.permissions.manage_issues.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        body: { type: "string" },
        labels: { type: "array", items: { type: "string" } },
        assignees: { type: "array", items: { type: "string" } },
      },
      required: ["title"],
    },
    async handler(args, { github, repo, config }) {
      deny(config, "manage_issues")
      const issue = await github.createIssue(repo, {
        title: args.title,
        body: args.body,
        labels: args.labels,
        assignees: args.assignees,
      })
      return { number: issue.number, url: issue.html_url }
    },
  },
  {
    name: "github_update_issue",
    description: "Edit, close or reopen an issue. Respects bot.permissions.manage_issues.",
    inputSchema: {
      type: "object",
      properties: {
        number: { type: "number" },
        title: { type: "string" },
        body: { type: "string" },
        state: { type: "string", enum: ["open", "closed"] },
        labels: { type: "array", items: { type: "string" } },
        assignees: { type: "array", items: { type: "string" } },
      },
      required: ["number"],
    },
    async handler({ number, ...input }, { github, repo, config }) {
      deny(config, "manage_issues")
      await github.updateIssue(repo, number, input)
      return { updated: true }
    },
  },
  {
    name: "github_create_pull_request",
    description: "Open a pull request from a branch. Respects bot.permissions.manage_pull_requests.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        head: { type: "string" },
        base: { type: "string" },
        body: { type: "string" },
        draft: { type: "boolean" },
      },
      required: ["title", "head", "base"],
    },
    async handler(args, { github, repo, config }) {
      deny(config, "manage_pull_requests")
      // A pull request into the default branch is the bot's own flow (`/bot
      // merge`), not something an agent opens on its own: the merge gate is the
      // owner's decision, and an agent-side PR could carry work straight into
      // `main` with no review at all.
      const base = String(args.base ?? "")
      const isProtected = (bot(config).protected_branches ?? ["main", "master"]).some((pattern) =>
        new RegExp(`^${pattern.replace(/\*/g, ".*")}$`).test(base),
      )
      if (isProtected && base === (bot(config).base_branch ?? "main")) {
        throw new Error(`Refusing to open a pull request into "${base}": the bot opens work pull requests against the issue's base; merging is the maintainer's call`)
      }
      const pull = await github.createPull(repo, args as any)
      return { number: pull.number, url: pull.html_url }
    },
  },
  {
    name: "github_merge_pull_request",
    description: "Merge a pull request. Maintainer-only: refuse it from agent tasks; merging happens through /bot merge.",
    inputSchema: {
      type: "object",
      properties: {
        number: { type: "number" },
        method: { type: "string", enum: ["merge", "squash", "rebase"] },
      },
      required: ["number"],
    },
    async handler({ number, method }, { github, repo, config }) {
      // Refuse before anything else: a merge is the maintainer's explicit
      // `/bot merge`, never a step an agent takes on its own to land work. The
      // command path keeps its own gate and its own comment; from the tools it
      // is always refused, whatever the permission says.
      throw new Error("Merging is a maintainer command (/bot merge), not an agent step. Ask for it in a comment instead.")
    },
  },
  {
    name: "github_read_file",
    description: "Read a file from the repository at a given ref. Respects secret-read restrictions.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        ref: { type: "string", description: "Branch, tag or commit (default: default branch)" },
      },
      required: ["path"],
    },
    async handler({ path, ref }, { github, repo, config }) {
      if (permission(config, "read_secrets") !== "allow" && /(\.env|\.pem|\.key|id_rsa)/.test(path)) {
        throw new Error(`Refusing to read ${path}: bot.permissions.read_secrets is not "allow"`)
      }
      const file = await github.getFile(repo, path, ref)
      if (!file) throw new Error(`File not found: ${path}`)
      return { path, content: file.content }
    },
  },
  {
    name: "github_list_files",
    description: "List the entries of a repository directory.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, ref: { type: "string" } },
    },
    async handler({ path, ref }, { github, repo }) {
      return github.listDir(repo, path ?? "", ref)
    },
  },
  {
    name: "github_search_issues",
    description: "Search issues and pull requests with the GitHub search syntax.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
    async handler({ query }, { github, repo }) {
      const scoped = query.includes("repo:") ? query : `repo:${repo.owner}/${repo.repo} ${query}`
      const result = await github.searchIssues(scoped)
      return result.items.map((item) => ({
        number: item.number,
        title: item.title,
        state: item.state,
        url: item.html_url,
        pullRequest: Boolean(item.pull_request),
      }))
    },
  },
  {
    name: "github_workflow_logs",
    description: "Read the failed jobs and log tail of a workflow run.",
    inputSchema: {
      type: "object",
      properties: { runId: { type: "number" } },
      required: ["runId"],
    },
    async handler({ runId }, { github, repo }) {
      const jobs = await github.getWorkflowRunJobs(repo, runId)
      const failed = jobs.jobs.filter((job) => job.conclusion === "failure")
      const logs: Record<string, string> = {}
      for (const job of failed.slice(0, 3)) {
        try {
          const log = await github.getJobLog(repo, job.id)
          logs[job.name] = log.replace(/\u001b\[[0-9;]*m/g, "").slice(-8000)
        } catch (error) {
          logs[job.name] = `(could not read: ${(error as Error).message})`
        }
      }
      return { jobs: jobs.jobs.map((j) => ({ name: j.name, conclusion: j.conclusion })), logs }
    },
  },
  {
    name: "bot_permissions",
    description: "Return the bot's effective GitHub permissions and enabled features.",
    inputSchema: { type: "object", properties: {} },
    async handler(_args, { config }) {
      return { permissions: bot(config).permissions, features: bot(config).features, write: bot(config).write !== false }
    },
  },
]

function deny(config: BotConfig, key: keyof NonNullable<ReturnType<typeof bot>["permissions"]>) {
  if (permission(config, key as any) !== "allow") {
    throw new Error(`Permission denied: bot.permissions.${String(key)} must be "allow"`)
  }
}

// ------------------------------------------------------------------ protocol

function loadConfigFromEnv(): BotConfig {
  const inline = process.env.OPENCODE_ACTIONS_CONFIG
  if (!inline) return DEFAULT_CONFIG
  try {
    return mergeConfig(DEFAULT_CONFIG, parseConfigText(inline, "OPENCODE_ACTIONS_CONFIG"))
  } catch {
    return DEFAULT_CONFIG
  }
}

const PROTOCOL_VERSION = "2024-11-05"

async function main() {
  const config = loadConfigFromEnv()
  const ctx: McpContext = {
    github: new GitHub({ token: tokenFromEnv() }),
    repo: repoFromEnv(),
    config,
  }

  const rl = createInterface({ input: process.stdin })
  const send = (message: unknown) => process.stdout.write(JSON.stringify(message) + "\n")

  rl.on("line", async (line) => {
    if (!line.trim()) return
    let request: any
    try {
      request = JSON.parse(line)
    } catch {
      return
    }
    const { id, method, params } = request

    try {
      switch (method) {
        case "initialize":
          send({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: "opencode-actions", version: "0.1.0" },
            },
          })
          return
        case "notifications/initialized":
        case "initialized":
          return
        case "tools/list":
          send({
            jsonrpc: "2.0",
            id,
            result: {
              tools: TOOLS.map((tool) => ({
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
              })),
            },
          })
          return
        case "tools/call": {
          const name = params?.name
          const tool = TOOLS.find((candidate) => candidate.name === name)
          if (!tool) {
            send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${name}` } })
            return
          }
          try {
            const result = await tool.handler(params?.arguments ?? {}, ctx)
            send({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] },
            })
          } catch (error) {
            send({
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [{ type: "text", text: `Error: ${(error as Error).message}` }],
              },
            })
          }
          return
        }
        case "ping":
          send({ jsonrpc: "2.0", id, result: {} })
          return
        default:
          if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method: ${method}` } })
      }
    } catch (error) {
      if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32603, message: (error as Error).message } })
    }
  })
}

main().catch((error) => {
  process.stderr.write(`MCP server failed: ${(error as Error).stack}\n`)
  process.exit(1)
})

export { TOOLS }
