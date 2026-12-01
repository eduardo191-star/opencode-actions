import { GitHub, type RepoRef } from "./github.js"
import { repoFromEnv } from "./github.js"

export interface RepoInfo {
  ref: RepoRef
  defaultBranch: string
  private: boolean
  archived: boolean
  fork: boolean
  disabled: boolean
}

export interface Stack {
  language: string
  packageManager?: string
  testCommand?: string
  buildCommand?: string
  lintCommand?: string
  files: string[]
}

export interface Detection {
  repo: RepoInfo
  stack: Stack
  /** Workflow files already present. */
  workflows: { name: string; path: string }[]
  /** True when the bot's own workflows are installed. */
  installed: boolean
}

/**
 * Lexically sniff the repository root. This is what makes the bot work in any
 * repository without being told the language: the prompt and the default
 * commands come from what is actually there.
 */
export function detectStack(rootFiles: string[]): Stack {
  const has = (...names: string[]) => names.some((name) => rootFiles.includes(name))
  const files = rootFiles

  // Node
  if (has("package.json")) {
    let packageManager = "npm"
    if (has("bun.lock", "bun.lockb")) packageManager = "bun"
    else if (has("pnpm-lock.yaml")) packageManager = "pnpm"
    else if (has("yarn.lock")) packageManager = "yarn"
    const run = packageManager === "npm" ? "npm run" : packageManager === "bun" ? "bun run" : packageManager === "pnpm" ? "pnpm run" : "yarn"
    return {
      language: "typescript/javascript",
      packageManager,
      testCommand: `${run} test`,
      buildCommand: `${run} build`,
      lintCommand: `${run} lint`,
      files,
    }
  }

  // Rust
  if (has("Cargo.toml")) {
    return { language: "rust", packageManager: "cargo", testCommand: "cargo test", buildCommand: "cargo build", lintCommand: "cargo clippy", files }
  }

  // Go
  if (has("go.mod")) {
    return { language: "go", packageManager: "go", testCommand: "go test ./...", buildCommand: "go build ./...", lintCommand: "go vet ./...", files }
  }

  // Python
  if (has("pyproject.toml", "setup.py", "requirements.txt", "Pipfile")) {
    const manager = has("poetry.lock") ? "poetry" : has("uv.lock") ? "uv" : has("Pipfile") ? "pipenv" : "pip"
    const test = manager === "poetry" ? "poetry run pytest" : manager === "uv" ? "uv run pytest" : manager === "pipenv" ? "pipenv run pytest" : "pytest"
    return { language: "python", packageManager: manager, testCommand: test, lintCommand: "ruff check .", files }
  }

  // JVM
  if (has("pom.xml")) return { language: "java", packageManager: "maven", testCommand: "mvn test", buildCommand: "mvn package", files }
  if (has("build.gradle", "build.gradle.kts", "settings.gradle")) {
    return { language: "java/kotlin", packageManager: "gradle", testCommand: "./gradlew test", buildCommand: "./gradlew build", files }
  }

  // Ruby
  if (has("Gemfile")) return { language: "ruby", packageManager: "bundler", testCommand: "bundle exec rspec", files }

  // PHP
  if (has("composer.json")) return { language: "php", packageManager: "composer", testCommand: "composer test", files }

  // C/C++
  if (has("CMakeLists.txt", "Makefile", "meson.build")) {
    return { language: "c/c++", packageManager: "cmake", testCommand: "ctest", buildCommand: "cmake --build build", files }
  }

  // .NET
  if (rootFiles.some((file) => file.endsWith(".sln") || file.endsWith(".csproj"))) {
    return { language: "c#", packageManager: "dotnet", testCommand: "dotnet test", buildCommand: "dotnet build", files }
  }

  // Swift
  if (has("Package.swift")) return { language: "swift", packageManager: "swift", testCommand: "swift test", files }

  // Dart / Flutter
  if (has("pubspec.yaml")) return { language: "dart", packageManager: "pub", testCommand: "dart test", files }

  // Docs-only or unknown
  if (has("README.md") && rootFiles.length <= 3) {
    return { language: "documentation", files }
  }

  return { language: "unknown", files }
}

export async function fetchRepoInfo(github: GitHub, ref: RepoRef): Promise<RepoInfo> {
  const data = await github.get<{
    default_branch: string
    private: boolean
    archived: boolean
    fork: boolean
    disabled: boolean
  }>(`/repos/${ref.owner}/${ref.repo}`)
  return {
    ref,
    defaultBranch: data.default_branch,
    private: data.private,
    archived: data.archived,
    fork: data.fork,
    disabled: data.disabled,
  }
}

/** Detect the stack and the workflows already in a repository. */
export async function detect(github: GitHub, ref: RepoRef): Promise<Detection> {
  const info = await fetchRepoInfo(github, ref)
  const root = await github.listDir(ref, "")
  const stack = detectStack(root.filter((entry) => entry.type === "file").map((entry) => entry.name))

  let workflows: { name: string; path: string }[] = []
  try {
    const entries = await github.listDir(ref, ".github/workflows")
    workflows = entries
      .filter((entry) => entry.type === "file" && /\.ya?ml$/.test(entry.name))
      .map((entry) => ({ name: entry.name, path: entry.path }))
  } catch {
    workflows = []
  }

  const installed = workflows.some((file) => file.name === "opencode-review.yml" || file.name === "opencode.yml")

  return { repo: info, stack, workflows, installed }
}

/**
 * The whole point of the app is that the bot acts as itself, not as the
 * repository's `GITHUB_TOKEN`. A `permissions:` block also *caps*
 * `GITHUB_TOKEN`, which is a separate credential, so both exist side by side:
 * the app token does the writing, and `GITHUB_TOKEN` keeps a narrow read scope
 * for anything else a step might touch.
 *
 * The action mints the installation token on every run, so what travels in the
 * repository secrets is the app id and private key, never a token that would
 * expire within the hour.
 */
/**
 * The `permissions:` block written into every workflow.
 *
 * This caps `GITHUB_TOKEN`, a credential separate from the app's installation
 * token. The app token does the writing; this block exists so that anything a
 * step does with the default token — checkout, a CLI that reads Actions, a
 * fallback path — has what it needs instead of failing with a 403 that looks
 * like a bot bug.
 *
 * `contents` varies: a review must never be able to push, so its workflow is
 * read-only on purpose. That is defence in depth behind the bot's own guard.
 */
export function workflowPermissions(options: { contents: "read" | "write" }): string {
  return [
    `  contents: ${options.contents}`,
    // Every scope the bot has ever needed, plus the ones GitHub requires for the
    // related operations. A missing scope is not a graceful failure: the run
    // dies with a 403 that looks like a bug in the bot, and the cause is a line
    // in a generated workflow nobody thinks to check.
    "  pull-requests: write",
    "  issues: write",
    "  checks: write",
    "  statuses: write",
    "  deployments: write",
    "  discussions: write",
    "  packages: write",
    "  actions: write",
    "  attestations: write",
    "  id-token: write",
    "  pages: write",
    "  security-events: write",
    "  models: read",
    // NOT `workflows: write`. It reads like the scope that lets a push touch
    // `.github/workflows/`, but it is not one of the keys `permissions:` accepts:
    // GitHub answers the whole workflow with "Unexpected value 'workflows'" and
    // refuses to parse it, so *no run starts at all* -- a repository dispatch is
    // still acknowledged with 204, which makes it look like the worker failed.
    // `workflows` is a GitHub App permission, granted on the app, not here; this
    // block only caps GITHUB_TOKEN, which carries `contents: write` and already
    // covers workflow files.
  ].join("\n")
}

export const APP_CREDENTIAL_WITH = [
  `          app-id: \${{ secrets.OPENCODE_APP_ID }}`,
  `          app-private-key: \${{ secrets.OPENCODE_APP_PRIVATE_KEY }}`,
].join("\n")

/**
 * The one workflow the installer writes into a repository.
 *
 * A single file, because every event shares the same runner, the same checkout
 * and the same action: five files meant five copies of that boilerplate, five
 * places to update, and five chances to disagree. GitHub bills per job, not per
 * file, so one workflow with one job and one event matrix spends exactly the
 * same minutes and is far easier to reason about.
 *
 * Every trigger is on the default branch or on a pull request that targets it.
 * Work on a side branch costs nothing until it becomes a pull request.
 */
export interface WorkflowFile {
  path: string
  content: string
}

export function workflowTemplates(options: {
  configRepo: string
  configRef?: string
  model?: string
  plugins?: string
  actionRef?: string
  /**
   * npm dist-tag the workflow installs. It is always `latest`: a repository
   * should run the newest published bot without a resync for every release.
   */
  version?: string
  stack?: Stack
}): WorkflowFile[] {
  const actionRef = options.actionRef ?? "v0"
  // Always the floating tag, even when a caller passes an exact version: the
  // npm `latest` tag is the source of truth for "the bot", and a pinned version
  // left repositories on an old release until the next template sync.
  const version = "latest"
  const configRef = options.configRef ?? "main"
  const plugins = options.plugins ?? "@eduardo191labs/opencode-free-pi@latest"

  const common = `          config-repo: ${options.configRepo}
          config-ref: ${configRef}
          plugins: '${plugins}'
          # Empty unless the repository configured a dashboard, so a deployment
          # without one runs exactly as it did before.
          dashboard-url: \${{ vars.OPENCODE_DASHBOARD_URL || '' }}
          dashboard-secret: \${{ secrets.OPENCODE_DASHBOARD_SECRET || '' }}`

  // Two ways in, one job.
  //
  //  - `repository_dispatch` of type `bot-event`: the Cloudflare Worker in
  //    `webhook/` already received the event, decided it was worth a runner and
  //    forwarded the payload. This path exists so the decision happens before a
  //    runner is allocated.
  //  - The native triggers remain for a deployment without the worker. Each is
  //    limited to the default branch or a pull request targeting it, so
  //    side-branch work costs nothing.
  //
  // There is exactly one job, so one runner per accepted event, and no step that
  // re-implements what the CLI already does: the payload file is handed straight
  // to the action, which unwraps the forwarded shape.
  return [
    {
      path: ".github/workflows/opencode.yml",
      content: `name: OpenCode
on:
  # One way in. The Cloudflare Worker in webhook/ receives every delivery,
  # decides whether it deserves a runner, and dispatches here with the payload
  # attached.
  #
  # The native triggers used to run alongside it, which meant every event fired
  # twice: once by GitHub and once by the worker. Two runs per comment, two
  # answers, two branches. Exactly one path has to own the event.
  repository_dispatch:
    types: [bot-event]
  # Manual runs, for a deployment without the worker.
  workflow_dispatch:

permissions:
${workflowPermissions({ contents: "write" })}

concurrency:
  # One run per thread: a newer request for the same issue or pull request
  # supersedes the older one, and two different threads run side by side.
  #
  # The path is the part that was wrong. The worker dispatches
  # { event, payload }, so the issue number arrives at
  # client_payload.payload.issue.number -- but this group used to read
  # client_payload.issue.number, one level short, so it never resolved and fell
  # through to repository.full_name. That is the same string for every
  # event in a repository: the group was opencode-<owner>/<repo>, so an opened
  # issue cancelled the comment being handled, and an unrelated thread cancelled
  # it too.
  #
  # The event name is in the key as well, so a review of a pull request does not
  # cancel an implementation on its branch -- those are different jobs on
  # different refs, and cancelling one for the other is how a run vanishes
  # halfway through.
  group: opencode-\${{ github.event.client_payload.event || github.event_name }}-\${{ github.event.client_payload.payload.issue.number || github.event.client_payload.payload.pull_request.number || github.event.client_payload.payload.workflow_run.id || github.run_id }}
  cancel-in-progress: true

jobs:
  bot:
    name: \${{ github.event.client_payload.event || github.event_name }}
    runs-on: ubuntu-latest
    # The worker applied every filter — drafts, own comments, side branches,
    # duplicates — before this run existed. Repeating them here would be two
    # places to keep in step.
    steps:
      - uses: actions/checkout@v4
        with:
          ref: \${{ github.event.client_payload.payload.pull_request.head.sha || github.event.client_payload.payload.workflow_run.head_sha || github.event.client_payload.payload.repository.default_branch || github.event.repository.default_branch }}
          fetch-depth: 0
          # The persisted credential is an http.<url>.extraheader carrying the
          # workflow token, which overrides any token in a push URL and can
          # never touch .github/workflows/. The action pushes with its own
          # (app) credential, so the checkout's must not survive in the config.
          persist-credentials: false

      # The forwarded payload is written to a file so the CLI reads one shape
      # from one path. It unwraps \`{ event, payload }\` itself.
      - name: Write the forwarded payload
        if: github.event_name == 'repository_dispatch'
        env:
          FORWARDED: \${{ toJSON(github.event.client_payload) }}
        run: printf '%s' "$FORWARDED" > "$RUNNER_TEMP/event.json"

      - uses: eduardo191-star/opencode-actions@${actionRef}
        with:
          event: \${{ github.event.client_payload.event || github.event_name }}
          # Pinned, not a floating tag. npm's CDN served the previous release
          # minutes after a publish, so a fix already on npm was not the one
          # that ran.
          version: ${version}
          github-token: \${{ secrets.GITHUB_TOKEN }}
          # Empty for a manual run: GitHub's own event file describes the
          # dispatch, not the event being handled, and the CLI says so.
          payload: \${{ github.event_name == 'repository_dispatch' && format('{0}/event.json', runner.temp) || '' }}
${common}
${APP_CREDENTIAL_WITH}
        env:
          FREEPI_JWT: \${{ secrets.FREEPI_JWT }}
`,
    },
  ]
}
