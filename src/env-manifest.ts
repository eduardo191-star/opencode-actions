#!/usr/bin/env node
/**
 * Every environment value the bot reacts to, in one list.
 *
 * The problem this solves: the bot is not one deployment. It is a workflow in
 * every repository the app can reach, plus a Worker, plus a release pipeline. A
 * secret that exists in twenty-one repositories and not the twenty-second is a
 * repository whose bot fails with an error nobody connects to a missing key. One
 * list, applied everywhere, is the only version of this that stays true.
 *
 * Three rules the file keeps:
 *
 *   1. **Declared, not discovered.** A name reaches a repository because it is in
 *      this list, not because someone remembered to add it. A test asserts that
 *      every `secrets.X` in a workflow has an entry here.
 *   2. **A secret is read from a file or the environment and never printed.** The
 *      sync reports `set`, `unchanged` or `missing` — never a value.
 *   3. **Absent is not empty.** A secret with no value is skipped rather than
 *      written as an empty string: an empty `OPENCODE_APP_PRIVATE_KEY` makes a
 *      run fail in a way that looks like a bug in the app, not a missing setup.
 *
 * The dashboard's Worker secrets are here too. They are a different kind of
 * deployment, but the same question — "does the value exist everywhere it is
 * needed" — and answering it in two places is how they drift.
 */

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/** Where the private files live, so a value can be given once on this machine. */
const CONFIG = join(homedir(), ".config", "opencode")

export interface EnvEntry {
  /** The name as GitHub and the Worker know it. */
  name: string
  /**
   * Where the value comes from: a path to read, or `env:NAME` for a variable in
   * the environment this script runs in. Absent means the entry exists but has
   * no value on this machine yet.
   */
  source?: string
  /**
   * `secret` values are written with `gh secret set` and are never readable
   * afterwards. `variable` values are written with `gh variable set` and are
   * visible in the repository's settings, which is right for anything that is not
   * a credential — a URL, a model name, an account id.
   */
  kind: "secret" | "variable"
  /** Shown in the sync report and in the setup docs. Never the value. */
  description: string
  /**
   * Only for the repository that publishes, which is the one holding the
   * workflows that need it. Everything else would be an unused copy.
   */
  publishingOnly?: boolean
  /**
   * Which deployed Workers need this as an encrypted secret.
   *
   * Worker secrets are write-only — the API never returns a value — so every one
   * is re-uploaded on each sync rather than compared. That is the only way to know
   * the Worker has the same value the repositories do.
   */
  workers?: string[]
  /**
   * The name the Worker binding actually uses, when it differs from the
   * repository's. GitHub reserves the `GITHUB_` prefix for secrets, so anything
   * that must be called that has to travel under another name.
   */
  binding?: string
}

/**
 * The list.
 *
 * Order is deliberate: the app credentials first because everything else is
 * useless without them, the provider last because a run with no model still
 * installs and configures correctly.
 */
export const ENV: EnvEntry[] = [
  // ----------------------------------------------------------- app identity
  {
    name: "OPENCODE_APP_ID",
    kind: "secret",
    description: "The GitHub App's id. Public in practice, but grouped with its key.",
    source: "literal:5976398",
  },
  {
    name: "OPENCODE_APP_PRIVATE_KEY",
    kind: "secret",
    description: "The app's PEM, used to mint installation tokens for the bot's own commits.",
    source: `file:${join(CONFIG, "app-opencode-actions-bot-new.pem")}`,
  },
  // `APP_ID`, `APP_SLUG` and `TARGET_REPO` are deliberately absent: they are plain
  // `[vars]` in the webhook's `wrangler.toml`, which is where a non-secret belongs
  // — versioned, reviewable, and applied by the deploy. Uploading them here created
  // a second writer for one binding, and Cloudflare refused it with "Binding name
  // already in use" while the old value stayed live. That is how the deployed
  // Worker kept the previous app's slug and stopped recognising its own mentions.
  {
    name: "APP_PRIVATE_KEY",
    kind: "secret",
    description: "The app's PEM, so the webhook Worker can mint installation tokens.",
    source: `file:${join(CONFIG, "app-opencode-actions-bot-new.pem")}`,
    workers: ["opencode-actions"],
  },
  {
    name: "WEBHOOK_SECRET",
    kind: "secret",
    description: "The value GitHub signs deliveries with, as the webhook Worker names it.",
    source: `file:${join(CONFIG, "webhook-secret.txt")}`,
    workers: ["opencode-actions"],
  },

  // ------------------------------------------------------------- the model
  {
    name: "FREEPI_JWT",
    kind: "secret",
    description: "Credential for the free-pi provider. A run without it has no model.",
    source: `file:${join(CONFIG, "free-pi.jwt")}`,
  },

  // ------------------------------------------------------------ the webhook
  {
    name: "OPENCODE_WEBHOOK_SECRET",
    kind: "secret",
    description: "Shared with the webhook Worker, which signs every forwarded event.",
    source: `file:${join(CONFIG, "webhook-secret.txt")}`,
  },

  // ----------------------------------------------------------- the dashboard
  {
    name: "OPENCODE_DASHBOARD_URL",
    kind: "variable",
    description: "Where a run sends its trace and opens its live room. Empty disables both.",
    // The custom domain, not the workers.dev hostname: the OAuth callback is
    // registered per hostname, and a trace sent to one while people sign in at the
    // other is two deployments pretending to be one.
    source: "literal:https://bot.echosmart.me",
  },
  {
    name: "OPENCODE_DASHBOARD_SECRET",
    kind: "secret",
    description: "The dashboard's TRACE_SECRET, so the runner can sign its batches.",
    // The same file both sides read, so the pair cannot drift.
    source: `file:${join(CONFIG, "dashboard-trace-secret.txt")}`,
  },

  // ------------------------------------------- the dashboard's own deployment
  {
    name: "CLOUDFLARE_API_TOKEN",
    kind: "secret",
    description: "Deploys the dashboard and applies its migrations.",
    source: `file:${join(CONFIG, "cloudflare-token.txt")}`,
    // Deploy-only, so only the repository that deploys holds it. A copy in every
    // repository is a token with Workers write access sitting in twenty-one
    // places that never call Cloudflare.
    publishingOnly: true,
  },
  {
    name: "CLOUDFLARE_ACCOUNT_ID",
    kind: "variable",
    description: "The account the dashboard's Worker and database live in.",
    source: "literal:dd34861303db0dac0f4384724282afbe",
    publishingOnly: true,
  },
  {
    // Named for GitHub's rule, not the Worker's: a repository secret may not start
    // with `GITHUB_` (422), so the value travels as `OAUTH_CLIENT_SECRET` and is
    // uploaded to the Worker as `GITHUB_CLIENT_SECRET`, which is what it reads.
    //
    // The value itself only GitHub can produce (app settings → "Generate a new
    // client secret"), and it is shown once.
    name: "OAUTH_CLIENT_SECRET",
    binding: "GITHUB_CLIENT_SECRET",
    kind: "secret",
    workers: ["opencode-actions-web"],
    description: "The app's OAuth client secret, uploaded to the Worker as GITHUB_CLIENT_SECRET.",
    source: `file:${join(CONFIG, "github-client-secret.txt")}`,
  },
  {
    name: "SESSION_SECRET",
    kind: "secret",
    workers: ["opencode-actions-web"],
    description: "Signs the dashboard's session cookie. Rotating it signs everyone out.",
    source: `file:${join(CONFIG, "dashboard-session-secret.txt")}`,
  },
  {
    name: "TRACE_SECRET",
    kind: "secret",
    workers: ["opencode-actions-web"],
    description: "Signs trace batches and live rooms. The same value as OPENCODE_DASHBOARD_SECRET.",
    source: `file:${join(CONFIG, "dashboard-trace-secret.txt")}`,
  },

  // --------------------------------------------------------------- releases
  {
    name: "NPM_TOKEN",
    kind: "secret",
    description: "Publishes the CLI. Only needed in the bot's own repository.",
    source: "env:NPM_TOKEN",
    // Publishing happens once, from the bot's own repository; a copy in every
    // repository would be a token sitting in twenty-one places it is not used.
    publishingOnly: true,
  },
]

/**
 * The value behind an entry, or null when it is not available here.
 *
 * A missing file is a setup step that has not happened yet, not an error: the
 * sync reports it and continues, because a half-configured machine should still
 * be able to push the half it has.
 */
export function readValue(entry: EnvEntry): string | null {
  if (!entry.source) return null

  if (entry.source.startsWith("literal:")) return entry.source.slice("literal:".length)

  if (entry.source.startsWith("env:")) {
    const value = process.env[entry.source.slice("env:".length)]
    return value && value.trim() ? value : null
  }

  if (entry.source.startsWith("file:")) {
    const path = entry.source.slice("file:".length)
    if (!existsSync(path)) return null
    const value = readFileSync(path, "utf8").trim()
    return value ? value : null
  }

  return null
}

/** Everything that must be uploaded to a Worker, grouped by which one. */
export function workerSecrets(): EnvEntry[] {
  return ENV.filter((entry) => (entry.workers?.length ?? 0) > 0)
}

/** The workers named by the manifest, so a sync can address them by name. */
export function workerNames(): string[] {
  const names = new Set<string>()
  for (const entry of ENV) for (const worker of entry.workers ?? []) names.add(worker)
  return [...names].sort()
}

/**
 * Everything that goes into a user repository's settings.
 *
 * `publishingOnly` entries are left out: they belong to this repository alone.
 */
export function repoSettings(): EnvEntry[] {
  return ENV.filter((entry) => !(entry.workers?.length ?? 0) && !entry.publishingOnly)
}

/** The entries this repository itself needs, including the publishing ones. */
export function ownRepoSettings(): EnvEntry[] {
  return ENV.filter((entry) => !(entry.workers?.length ?? 0))
}
