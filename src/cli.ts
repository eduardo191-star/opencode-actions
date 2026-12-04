#!/usr/bin/env node
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { GitHub, repoFromEnv, tokenFromEnv } from "./github.js"
import { appClient, appCredentialsFromEnv, findInstallation, installationToken } from "./app-auth.js"
import { loadConfig, resolveSecretEnv, providerAuthPlan } from "./loader.js"
import { compileConfig, describeCapabilities } from "./compile.js"
import { createRenderer } from "./runner.js"
import {
  describePull,
  dispatch,
  handleComment,
  handleWorkflowFailure,
  mergePull,
  reviewPullRequest,
  type Context,
  type EventName,
} from "./actions.js"
import { helpText } from "./commands.js"

interface CliOptions {
  event: EventName | "run"
  payload?: string
  config?: string
  configRepo?: string
  configRef?: string
  workspace: string
  mode?: string
  prompt?: string
  pr?: number
  issue?: number
  runId?: number
  dryRun: boolean
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const workspace = options.workspace ?? process.env.GITHUB_WORKSPACE ?? process.cwd()

  const repo = repoFromEnv()

  // A GitHub App installation token is preferred when the workflow carries the
  // app credentials: it is scoped to the installed repositories and to the
  // permissions the owner granted, so it cannot write anywhere else. The token
  // is also exported as GITHUB_TOKEN because `git push` reads it from there.
  const log = (message: string) => {
    // Everything diagnostic goes to stderr so the workflow can capture stdout.
    process.stderr.write(`[opencode-actions] ${message}\n`)
  }

  const app = appCredentialsFromEnv()
  let token: string
  if (app) {
    const installation = await findInstallation(appClient(app), repo.owner, repo.repo)
    if (!installation) {
      const slug = process.env.OPENCODE_APP_SLUG ?? "opencode-actions-bot-new"
      throw new Error(
        `the GitHub App is not installed on ${repo.owner}/${repo.repo}; install it at https://github.com/apps/${slug}/installations/new`,
      )
    }
    token = (await installationToken(app, installation.id)).token
    process.env.GITHUB_TOKEN = token
    // Which credential wrote is the first question after a 403, and it is not
    // visible from the log otherwise: the app token and the workflow token look
    // identical to `git push`. The installation id and its expiry are enough to
    // tell them apart and to know when a stale token is suspected.
    log(
      `credentials: GitHub App installation ${installation.id} ` +
        `(expires ${new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(11, 16)} UTC)`,
    )
  } else {
    token = tokenFromEnv()
    log(`credentials: GITHUB_TOKEN from the workflow; the app is not configured`)
  }

  const github = new GitHub({ token })

  const { config, sources } = await loadConfig({
    workspace,
    github,
    configRepo: options.configRepo ?? process.env.OPENCODE_ACTIONS_CONFIG_REPO,
    configRef: options.configRef ?? process.env.OPENCODE_ACTIONS_CONFIG_REF ?? "main",
    inline: options.config,
  })

  // The MCP server runs as a child process and re-reads the configuration to
  // enforce permissions on every tool call. The resolved text is handed over
  // here so it sees the same rules this run was compiled with — a server that
  // reloaded the remote config on its own could enforce a different version.
  process.env.OPENCODE_ACTIONS_CONFIG ??= JSON.stringify(config)

  log(`config sources: ${sources.join(" → ")}`)
  log(`repository: ${repo.owner}/${repo.repo}`)

  const ctx: Context = { github, repo, config, workspace, log }

  // Provider credentials: export the mapped env and log in non-interactively.
  const secretEnv = resolveSecretEnv(config)
  for (const [key, value] of Object.entries(secretEnv)) process.env[key] = value
  for (const auth of providerAuthPlan(config)) {
    log(`provider credentials available for ${auth.provider}`)
  }

  // The command reference is generated from the same function that answers a
  // bare `/` in a comment, so the document and the bot cannot disagree about
  // which commands exist or what they do.
  if (options.mode === "commands" || options.mode === "help") {
    process.stdout.write(helpText(config) + "\n")
    return
  }

  if (options.mode === "config") {
    const compiled = compileConfig(config, { mode: "review", workspace })
    process.stdout.write(
      JSON.stringify(
        { config, compiled: compiled.content, sources, warnings: compiled.warnings },
        null,
        2,
      ),
    )
    return
  }

  if (options.mode === "capabilities") {
    process.stdout.write(describeCapabilities(config).join("\n") + "\n")
    return
  }

  if (options.mode === "detect") {
    const { detect } = await import("./detect.js")
    const found = await detect(github, repo)
    process.stdout.write(JSON.stringify(found, null, 2) + "\n")
    return
  }

  if (options.mode === "plan") {
    const { workflowTemplates, detect } = await import("./detect.js")
    const found = await detect(github, repo)
    process.stdout.write(JSON.stringify({ stack: found.stack, workflows: workflowTemplates({
      configRepo: options.configRepo ?? process.env.OPENCODE_ACTIONS_CONFIG_REPO ?? "",
      model: typeof config.opencode?.model === "string" ? config.opencode.model : undefined,
    }) }, null, 2) + "\n")
    return
  }

  if (options.event === "run") {
    process.stdout.write(helpText(config) + "\n")
    return
  }

  const read = await readPayload(options.payload)
  if (!read) {
    log("no event payload found; set GITHUB_EVENT_PATH or pass --payload")
    process.exitCode = 1
    return
  }
  const { payload, intent } = read
  if (process.env.OPENCODE_DASHBOARD_URL && process.env.OPENCODE_TRACE_SECRET && !process.env.OPENCODE_TRACE_KEY) {
    process.env.OPENCODE_TRACE_KEY = randomUUID()
  }

  log(`event: ${options.event} (action: ${payload.action ?? "n/a"})`)
  if (intent) log(`triage: ${intent.intent}${intent.reason ? ` (${intent.reason})` : ""}`)
  // The banner lives outside the run's fold. In github mode the renderer opens a
  // `::group::`, so it is closed immediately: an unclosed group would swallow
  // every later line of the job into the banner.
  const renderer = createRenderer("github", process.stderr)
  renderer.banner([`opencode-actions · ${options.event}`, `repo ${repo.owner}/${repo.repo}`])
  renderer.close()

  if (options.dryRun) {
    const compiled = compileConfig(config, { mode: "review", workspace })
    log("dry run: not contacting GitHub or running the agent")
    process.stdout.write(JSON.stringify({ event: options.event, action: payload.action, compiled: compiled.content }, null, 2))
    return
  }

  const result = await dispatch(ctx, options.event, payload, intent)
  process.stdout.write(JSON.stringify(result ?? { ok: true }) + "\n")
}

/**
 * Read the event payload.
 *
 * Two shapes reach this function: GitHub's native payload, and the one the
 * Cloudflare worker forwards, which is `{ event, payload }`. Unwrapping here
 * means the workflow can pass the file as-is and no step needs a JSON parser of
 * its own: one parser, one schema, one place to fix a bug.
 */
async function readPayload(path?: string): Promise<{ payload: any; intent?: { intent: string; reason?: string } } | null> {
  const file = path ?? process.env.GITHUB_EVENT_PATH
  if (!file || !existsSync(file)) return null
  const data = JSON.parse(await readFile(file, "utf8"))

  // The forwarded shape. `intent` is the Cloudflare worker's triage decision:
  // it read the event and said what it wants, so the run uses that instead of
  // deriving it again from the payload.
  if (data && typeof data === "object" && "payload" in data && "event" in data) {
    // The dashboard names the room in the same object. Read here, because this is
    // the one place that sees the whole forwarded shape.
    const inner = data.payload as Record<string, unknown> | null
    const traceKey =
      (inner && typeof inner.traceKey === "string" && inner.traceKey) ||
      (typeof data.traceKey === "string" && data.traceKey) ||
      (typeof data.delivery === "string" && data.delivery) ||
      ""
    if (traceKey) process.env.OPENCODE_TRACE_KEY = traceKey
    const runId = inner && typeof inner.runId === "number" ? inner.runId : typeof data.runId === "number" ? data.runId : undefined
    if (runId !== undefined) process.env.OPENCODE_RUN_ID = String(runId)
    return { payload: data.payload, intent: data.intent ?? undefined }
  }
  return { payload: data }
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    event: (process.env.OPENCODE_ACTIONS_EVENT as EventName) ?? "pull_request",
    workspace: process.env.GITHUB_WORKSPACE ?? process.cwd(),
    dryRun: false,
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    const next = () => argv[++index]
    switch (arg) {
      case "--event":
        options.event = next() as EventName
        break
      case "--payload":
        options.payload = next()
        break
      case "--config":
        options.config = next()
        break
      case "--config-file": {
        const file = next()
        options.config = file && existsSync(file) ? readFileSync(file, "utf8") : undefined
        break
      }
      case "--config-repo":
        options.configRepo = next()
        break
      case "--config-ref":
        options.configRef = next()
        break
      case "--workspace":
        options.workspace = next()!
        break
      case "--mode":
        options.mode = next()
        break
      case "--pr":
        options.pr = Number(next())
        break
      case "--issue":
        options.issue = Number(next())
        break
      case "--run-id":
        options.runId = Number(next())
        break
      case "--dry-run":
        options.dryRun = true
        break
      case "--help":
      case "-h":
        process.stdout.write(usage())
        process.exit(0)
        break
      default:
        if (arg.startsWith("--")) {
          process.stderr.write(`Unknown flag ${arg}\n`)
          process.exit(2)
        }
    }
  }
  return options
}

function usage() {
  return `opencode-actions — GitHub bot for OpenCode

Usage:
  opencode-actions --event <event> [flags]

  pull_request, pull_request_review_comment, issue_comment, issues, workflow_run, push, workflow_dispatch

Flags:
  --payload <file>       Event payload (default: $GITHUB_EVENT_PATH)
  --config <json|yaml>   Inline configuration
  --config-repo <repo>   Configuration repository, "owner/repo"
  --config-ref <ref>     Configuration repository ref (default: main)
  --workspace <dir>      Checkout directory (default: $GITHUB_WORKSPACE)
  --mode <mode>          config | capabilities | commands | review | issues | autofix | run
  --dry-run              Print the compiled config and exit

Environment:
  GITHUB_TOKEN           Required
  OPENCODE_APP_ID        GitHub App id (preferred over GITHUB_TOKEN)
  OPENCODE_APP_PRIVATE_KEY  GitHub App private key (PEM)
  GITHUB_REPOSITORY      Required, "owner/repo"
  GITHUB_EVENT_PATH      Event payload path
  OPENCODE_BOT_MODEL     Override the model
`
}

main().catch((error) => {
  process.stderr.write(`\nopencode-actions failed: ${(error as Error).stack ?? error}\n`)
  process.exit(1)
})

// Re-export the public surface so the package entry point stays one file.
export { reviewPullRequest, handleComment, handleWorkflowFailure, describePull, mergePull, dispatch }
export type { Context, EventName }
