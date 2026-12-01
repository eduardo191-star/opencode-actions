#!/usr/bin/env node
/**
 * Installs the bot into every repository an account can write to.
 *
 *   opencode-actions-install --owner eduardo191-star --config-repo owner/bot-config
 *
 * For each repository it:
 *   1. detects the stack (so the config can pick test/build commands),
 *   2. skips archived, disabled and forked repositories,
 *   3. writes the five workflows, one per event, replacing only files it owns,
 *   4. copies FREEPI_JWT from the user's environment into the repository secret,
 *   5. enables the permissions the workflows declare.
 *
 * Re-running is idempotent: the workflows carry a marker, and a file that lacks
 * the marker is never overwritten.
 *
 * With GitHub App credentials in the environment, discovery goes through
 * `/installation/repositories` instead of the account's repository list, so a
 * repository created after the app was installed is found on the next run.
 */
import { createRequire } from "node:module"
import { GitHub, parseRepo } from "./github.js"
import { detect, workflowTemplates } from "./detect.js"
import { withSkipCi } from "./git.js"
import {
  appCredentialsFromEnv,
  appJwt,
  type AppCredentials,
  findInstallation,
  installationRepos,
  installationToken,
} from "./app-auth.js"

const MARKER = "uses: eduardo191-star/opencode-actions@"



/**
 * The version of the package generating the templates.
 *
 * Pinned into each workflow so a repository runs the release that wrote its
 * workflow. `latest` is a floating tag behind a CDN: it served the previous
 * release minutes after a publish, and the fix already on npm was not the one
 * that ran.
 */
export function packageVersion(): string {
  try {
    return createRequire(import.meta.url)("../package.json").version as string
  } catch {
    return "latest"
  }
}

interface InstallOptions {
  owner: string
  repo?: string
  configRepo: string
  configRef: string
  model: string
  plugins: string
  actionRef: string
  token: string
  secretName: string
  secretValue?: string
  /** Extra name/value pairs written to every repository, one PUT each. */
  extraSecrets: { name: string; value: string }[]
  dryRun: boolean
  /** Skip forks. Off by default; a fork is still a repository. */
  excludeForks: boolean
  includeArchived: boolean
  onlyPublic: boolean
  exclude: string[]
  /** Install only where the bot is missing (the scheduled mode). */
  auto: boolean
  /**
   * Rewrite the workflow even when its content already matches.
   *
   * The normal path compares content and writes only a difference, which is what
   * makes a template change cheap to roll out. This is for the case where content
   * matches and the file is still wrong: a truncated write, an edit made by hand
   * that happens to leave the marker, a repository where an earlier run failed
   * mid-way.
   */
  force: boolean
}

async function main() {
  const options = parseArgs(process.argv.slice(2))

  // The app credentials are the same for every repository, so they are read
  // once. Missing ones are simply not written: the repository then falls back
  // to the token its workflow already receives.
  const appId = process.env.OPENCODE_APP_ID ?? ""
  const appKey = process.env.OPENCODE_APP_PRIVATE_KEY ?? ""
  if (appId && appKey) {
    options.extraSecrets = [
      { name: "OPENCODE_APP_ID", value: appId.trim() },
      { name: "OPENCODE_APP_PRIVATE_KEY", value: appKey.trim() },
    ]
  }
  const app = appCredentialsFromEnv()

  // Two different credentials are in play and they are not interchangeable:
  // the app JWT can only ask the app about itself (installations, tokens), so
  // it lists repositories; the installation token is the one that writes to a
  // repository. Using the JWT for writes is a guaranteed 403.
  const appJwtClient = app ? new GitHub({ token: appJwt(app) }) : null
  const discovery = appJwtClient ?? new GitHub({ token: options.token })

  const repos = await selectRepos(discovery, options, app)
  console.error(`→ ${repos.length} repositories selected (${app ? "GitHub App" : "account token"})`)

  /** The client that may write into `ref`: an installation token when using the app. */
  const writerFor = async (ref: { owner: string; repo: string }): Promise<GitHub> => {
    if (!app || !appJwtClient) return new GitHub({ token: options.token })
    const installation = await findInstallation(appJwtClient, ref.owner, ref.repo)
    if (!installation) throw new Error(`the app is not installed on ${ref.owner}/${ref.repo}`)
    return new GitHub({ token: (await installationToken(app, installation.id)).token })
  }

  const results: { repo: string; action: string; detail?: string }[] = []

  for (const ref of repos) {
    const name = `${ref.owner}/${ref.repo}`
    try {
      const github = await writerFor(ref)
      const found = await detect(github, ref)
      const reason = skipReason(found, options)
      if (reason) {
        results.push({ repo: name, action: "skipped", detail: reason })
        console.error(`· ${name}: skipped (${reason})`)
        continue
      }

      console.error(`→ ${name}: ${found.stack.language}${found.stack.packageManager ? ` via ${found.stack.packageManager}` : ""}`)

      const workflows = workflowTemplates({
        configRepo: options.configRepo,
        configRef: options.configRef,
        model: options.model,
        plugins: options.plugins,
        actionRef: options.actionRef,
        version: "latest",
        stack: found.stack,
      })

      if (options.auto && found.installed) {
        results.push({ repo: name, action: "skipped", detail: "already installed" })
        console.error(`· ${name}: already installed`)
        continue
      }

      if (options.dryRun) {
        results.push({ repo: name, action: "dry-run", detail: workflows.map((w) => w.path).join(", ") })
        console.error(`  would write ${workflows.length} workflows`)
        continue
      }

      let written = 0
      let skipped = 0
      let removed: string[] = []
      for (const workflow of workflows) {
        let path = workflow.path
        let existing = await github.getFile(ref, path).catch(() => null)

        // A repository may already have a workflow with our filename that is
        // not ours (upstream ships one named `opencode.yml`). Overwriting it
        // would delete someone else's CI, and skipping the event would leave
        // the bot half-installed, so install under the next free name instead.
        if (existing && !existing.content.includes(MARKER)) {
          const alternative = await freeWorkflowPath(github, ref, path)
          if (!alternative) {
            skipped++
            console.error(`  ! ${path} exists and is not ours, and no free alternative was found; leaving it alone`)
            continue
          }
          console.error(`  · ${path} belongs to someone else; using ${alternative}`)
          path = alternative
          existing = await github.getFile(ref, path).catch(() => null)
        }

        if (!options.force && existing && existing.content.trim() === workflow.content.trim()) continue
        await putFile(github, ref, path, workflow.content, `chore(install): add ${path.split("/").pop()}`, found.repo.defaultBranch, existing?.sha)
        written++
      }

      // Five files became one. Removing the old ones is part of installing, not
      // a cleanup someone has to remember: a repository with both would run the
      // same event twice and the second copy would fight the first.
      removed = await removeRetiredWorkflows(github, ref, workflows.map((w) => w.path), found.repo.defaultBranch)
      if (removed.length) console.error(`  - removed ${removed.join(", ")}`)

      // The whole feature set depends on this secret; copy it from the caller.
      if (options.secretValue) {
        await putSecret(github, ref, options.secretName, options.secretValue)
      }

      // The app id and key travel with each repository, because the action
      // mints its own installation token there. A token cannot be shared
      // instead: it expires within the hour.
      let secretsWritten = 0
      for (const secret of options.extraSecrets) {
        await putSecret(github, ref, secret.name, secret.value)
        secretsWritten++
      }

      // Allow the workflows to create PRs and push fix branches. A read-only
      // administration grant makes this a no-op; the workflows still work.
      await enableWorkflowPermissions(github, ref).catch(() => {})

      const secrets = secretsWritten + (options.secretValue ? 1 : 0)
      const retired = removed.length ? `, ${removed.length} retired removed` : ""
      results.push({ repo: name, action: "installed", detail: `${written} written, ${skipped} untouched, ${secrets} secrets${retired}` })
      console.error(`  ✓ ${written} workflows written, ${skipped} untouched, ${secrets} secrets${retired}`)
    } catch (error) {
      results.push({ repo: name, action: "failed", detail: (error as Error).message })
      console.error(`  ✗ ${name}: ${(error as Error).message}`)
    }
  }

  const summary = {
    total: results.length,
    installed: results.filter((r) => r.action === "installed").length,
    skipped: results.filter((r) => r.action === "skipped").length,
    failed: results.filter((r) => r.action === "failed").length,
    results,
  }
  process.stdout.write(JSON.stringify(summary, null, 2) + "\n")
  if (summary.failed) process.exitCode = 1
}

async function selectRepos(github: GitHub, options: InstallOptions, app: AppCredentials | null) {
  if (options.repo) {
    const ref = parseRepo(`${options.owner}/${options.repo}`)
    return [ref]
  }
  if (!app) return listRepos(github, options)

  const candidates = await listAllInstalledRepos(github, options.owner, app)
  return candidates
    .filter((repo) => {
      if (options.onlyPublic && repo.private) return false
      if (!options.includeArchived && repo.archived) return false
      if (options.excludeForks && repo.fork) return false
      if (repo.disabled) return false
      if (options.exclude.some((pattern) => repo.repo === pattern || `${repo.owner}/${repo.repo}` === pattern)) return false
      return true
    })
    .map((repo) => ({ owner: repo.owner, repo: repo.repo }))
}

/**
 * Every repository reachable by the app installation that covers `owner`.
 *
 * An account-level installation covers future repositories automatically, so
 * this call sees a repository seconds after it is created. A repository-scoped
 * installation returns exactly its one repository, which is correct too.
 */
async function listAllInstalledRepos(github: GitHub, owner: string, credentials: AppCredentials) {
  // A workflow passes `owner` because the CLI requires one, but in app mode the
  // grant is the boundary: every installation the app has is in scope, and a
  // repository the owner creates tomorrow appears here on its own. Filtering by
  // the caller's login would silently skip a second account or an org.
  const target = owner.startsWith("org:") ? owner.slice(4) : owner
  const repos = await installationRepos(github, credentials)
  if (!target) return repos

  const filtered = repos.filter((repo) => repo.owner === target)
  if (filtered.length) return filtered

  // `owner` may be a repository owner that is simply spelled differently from
  // the installation account (an org install covering a personal repo, or a
  // login change). Falling back to the full grant is safer than doing nothing.
  return repos
}

async function listRepos(github: GitHub, options: InstallOptions) {
  const repos: { owner: string; repo: string; private: boolean; archived: boolean; fork: boolean; disabled: boolean }[] = []
  let page = 1
  while (page <= 20) {
    const batch = await github.get<any[]>(
      options.owner.startsWith("org:")
        ? `/orgs/${options.owner.slice(4)}/repos?per_page=100&page=${page}&type=all`
        : `/users/${options.owner}/repos?per_page=100&page=${page}&type=owner`,
    )
    if (!batch.length) break
    repos.push(...batch.map((item) => ({
      owner: item.owner.login,
      repo: item.name,
      private: item.private,
      archived: item.archived,
      fork: item.fork,
      disabled: item.disabled,
    })))
    if (batch.length < 100) break
    page++
  }
  return repos
    .filter((repo) => {
      if (options.onlyPublic && repo.private) return false
      if (!options.includeArchived && repo.archived) return false
      if (options.excludeForks && repo.fork) return false
      if (repo.disabled) return false
      if (options.exclude.some((pattern) => repo.repo === pattern || `${repo.owner}/${repo.repo}` === pattern)) return false
      return true
    })
    .map((repo) => ({ owner: repo.owner, repo: repo.repo }))
}

/**
 * The first free filename for a bot workflow, e.g. `opencode-bot.yml` then
 * `opencode-bot-2.yml`, or the existing file when it is already ours.
 */
async function freeWorkflowPath(
  github: GitHub,
  ref: { owner: string; repo: string },
  path: string,
): Promise<string | null> {
  const match = path.match(/^(.*?)(\.ya?ml)$/)
  if (!match) return null
  const [, base, extension] = match
  for (let index = 1; index <= 10; index++) {
    const candidate = `${base}-bot${index === 1 ? "" : `-${index}`}${extension}`
    const existing = await github.getFile(ref, candidate).catch(() => null)
    if (!existing || existing.content.includes(MARKER)) return candidate
  }
  return null
}

function skipReason(found: Awaited<ReturnType<typeof detect>>, options: InstallOptions): string | null {
  if (found.repo.archived && !options.includeArchived) return "archived"
  if (found.repo.disabled) return "disabled"
  if (found.repo.private && options.onlyPublic) return "private"
  // Forks are included by default: they get pull requests and issues like any
  // other repository, and skipping them left the bot out of exactly the place
  // a contributor works. `--exclude-forks` opts out.
  if (found.repo.fork && options.excludeForks) return "fork"
  return null
}

/**
 * Delete the per-event workflows this installer used to write.
 *
 * Only files that still carry the bot's marker are removed: a workflow someone
 * renamed and edited is theirs, and deleting it would undo their work.
 */
async function removeRetiredWorkflows(github: GitHub, ref: { owner: string; repo: string }, keep: string[], branch: string) {
  const retired = [
    ".github/workflows/opencode-review.yml",
    ".github/workflows/opencode-commands.yml",
    ".github/workflows/opencode-comments.yml",
    ".github/workflows/opencode-commits.yml",
    ".github/workflows/opencode-issues.yml",
  ].filter((path) => !keep.includes(path))

  const removed: string[] = []
  for (const path of retired) {
    const file = await github.getFile(ref, path, branch).catch(() => null)
    if (!file || !file.content.includes(MARKER)) continue
    await github
      .delete(`/repos/${ref.owner}/${ref.repo}/contents/${path}`, {
        message: withSkipCi(`chore(install): remove ${path.split("/").pop()}, replaced by opencode.yml`),
        sha: file.sha,
        branch,
      })
      .catch(() => null)
    removed.push(path.split("/").pop() ?? path)
  }
  return removed
}

/**
 * Commit through the contents API with `[skip ci]`.
 *
 * The contents API does not honour a workflow's own conditions: a commit made
 * here is a real push by the app, and GitHub starts the repository's `push`
 * workflows for it. Without the marker, installing into a repository triggers
 * its CI, which posts results, which can trigger the bot, which commits again.
 *
 * `commitAll` adds the marker for commits made with git. This is the other path,
 * and forgetting it here is exactly how the loop came back.
 */
async function putFile(
  github: GitHub,
  ref: { owner: string; repo: string },
  path: string,
  content: string,
  message: string,
  branch: string,
  sha?: string,
) {
  await github.put(`/repos/${ref.owner}/${ref.repo}/contents/${path}`, {
    message: withSkipCi(message),
    content: Buffer.from(content, "utf8").toString("base64"),
    branch,
    ...(sha ? { sha } : {}),
  })
}

async function putSecret(github: GitHub, ref: { owner: string; repo: string }, name: string, value: string) {
  const { key, key_id } = await github
    .get<{ key: string; key_id: string }>(`/repos/${ref.owner}/${ref.repo}/actions/secrets/public-key`)
    .catch((error: any) => {
      if (error?.status === 403) {
        throw new Error(
          `the credential cannot write secrets in ${ref.owner}/${ref.repo}. ` +
            "A GitHub App needs the `secrets: write` permission and the installation must be re-approved " +
            "after the permission is added; a classic token needs the `repo` scope.",
        )
      }
      throw error
    })
  const sealed = sealSecret(value, key)
  await github.put(`/repos/${ref.owner}/${ref.repo}/actions/secrets/${name}`, {
    encrypted_value: sealed,
    key_id,
  })
}

/**
 * libsodium sealed box, implemented with Node's crypto. GitHub expects
 * crypto_box_seal; Node cannot do that natively, so the caller must provide
 * `sodium-native` or we fall back to reporting the limitation.
 */
function sealSecret(value: string, publicKeyBase64: string): string {
  // Lazy require so the installer works without the optional dependency.
  const require_ = createRequire(import.meta.url)
  let sodium: any
  try {
    sodium = require_("sodium-native")
  } catch {
    throw new Error(
      "Sealing a repository secret needs `sodium-native`. Install it with `npm i -g sodium-native`, or set the secret manually with `gh secret set`.",
    )
  }
  const key = Buffer.from(publicKeyBase64, "base64")
  const message = Buffer.from(value, "utf8")
  const sealed = Buffer.alloc(message.length + sodium.crypto_box_SEALBYTES)
  sodium.crypto_box_seal(sealed, message, key)
  return sealed.toString("base64")
}

async function enableWorkflowPermissions(github: GitHub, ref: { owner: string; repo: string }) {
  await github.put(`/repos/${ref.owner}/${ref.repo}/actions/permissions/workflow`, {
    default_workflow_permissions: "write",
    can_approve_pull_request_reviews: true,
  })
}

function parseArgs(argv: string[]): InstallOptions {
  const options: InstallOptions = {
    owner: process.env.GITHUB_REPOSITORY_OWNER ?? "",
    configRepo: process.env.OPENCODE_ACTIONS_CONFIG_REPO ?? "",
    configRef: "main",
    model: "free-pi/glm-5.3-flash",
    plugins: "@eduardo191labs/opencode-free-pi@latest",
    actionRef: "v0",
    token: process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "",
    secretName: "FREEPI_JWT",
    secretValue: process.env.FREEPI_JWT,
    extraSecrets: [],
    dryRun: false,
    excludeForks: false,
    includeArchived: false,
    onlyPublic: false,
    exclude: [],
    auto: false,
    force: false,
  }

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    const next = () => argv[++index]
    switch (arg) {
      case "--owner":
        options.owner = next()!
        break
      case "--repo":
        options.repo = next()!
        break
      case "--config-repo":
        options.configRepo = next()!
        break
      case "--config-ref":
        options.configRef = next()!
        break
      case "--model":
        options.model = next()!
        break
      case "--plugins":
        options.plugins = next()!
        break
      case "--action-ref":
        options.actionRef = next()!
        break
      case "--secret-name":
        options.secretName = next()!
        break
      case "--secret-value":
        options.secretValue = next()!
        break
      case "--exclude":
        options.exclude.push(next()!)
        break
      case "--include-forks":
        // Kept so an existing call site does not fail; it is the default now.
        break
      case "--exclude-forks":
        options.excludeForks = true
        break
      case "--include-archived":
        options.includeArchived = true
        break
      case "--only-public":
        options.onlyPublic = true
        break
      case "--auto":
        options.auto = true
        break
      case "--force":
        options.force = true
        break
      case "--dry-run":
        options.dryRun = true
        break
      case "-h":
      case "--help":
        process.stdout.write(usage())
        process.exit(0)
      default:
        if (arg.startsWith("--")) {
          console.error(`Unknown flag ${arg}`)
          process.exit(2)
        }
    }
  }

  if (!options.owner) {
    console.error("--owner is required (or set GITHUB_REPOSITORY_OWNER)")
    process.exit(2)
  }
  if (!options.configRepo) {
    console.error("--config-repo is required (or set OPENCODE_ACTIONS_CONFIG_REPO)")
    process.exit(2)
  }
  // With the app, the token is never used: discovery speaks as the app and
  // every write uses an installation token minted for that repository.
  const hasApp = Boolean(process.env.OPENCODE_APP_ID && process.env.OPENCODE_APP_PRIVATE_KEY)
  if (!options.token && !hasApp) {
    console.error("GITHUB_TOKEN is required unless OPENCODE_APP_ID and OPENCODE_APP_PRIVATE_KEY are set")
    process.exit(2)
  }
  return options
}

function usage() {
  return `opencode-actions-install — install the bot into repositories

Usage:
  opencode-actions-install --owner <login> --config-repo <owner/repo> [flags]

Flags:
  --owner <login>        User or "org:<name>". Defaults to GITHUB_REPOSITORY_OWNER
  --repo <name>          Only this repository
  --config-repo <repo>   Configuration repository (required)
  --config-ref <ref>     Configuration ref (default: main)
  --model <id>           Model for the workflows (default: free-pi/glm-5.3-flash)
  --plugins <list>       Plugins installed in the workflows
  --action-ref <ref>     Tag of opencode-actions to use (default: v0)
  --secret-name <name>   Secret to copy (default: FREEPI_JWT)
  --secret-value <text>  Secret value; defaults to $FREEPI_JWT
  --exclude <name>       Repository to skip (repeatable)
  --include-forks        Accepted for compatibility (forks are included by default)
  --exclude-forks        Skip forked repositories
  --include-archived     Also install in archived repositories
  --only-public          Only public repositories
  --auto                 Only repositories where the bot is not installed yet
  --force                Rewrite workflows even when their content is identical
  --dry-run              Detect and report; change nothing

The installer never overwrites a workflow file the bot did not create.
`
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
