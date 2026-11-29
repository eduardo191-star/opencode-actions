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
  ].join("\n")
}

export const APP_CREDENTIAL_WITH = [
  `          app-id: \${{ secrets.OPENCODE_APP_ID }}`,
  `          app-private-key: \${{ secrets.OPENCODE_APP_PRIVATE_KEY }}`,
].join("\n")

/**
 * The set of workflows the installer writes into a repository. Each one is
 * narrow: it only runs on its own event, so a repository with a busy PR queue
 * does not spend runners on unrelated events.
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
  stack?: Stack
}): WorkflowFile[] {
  const actionRef = options.actionRef ?? "v0"
  const configRef = options.configRef ?? "main"
  const model = options.model ?? "free-pi/deepseek-v4.1-flash#max"
  const plugins = options.plugins ?? "@eduardo191labs/opencode-free-pi@latest"

  const writePerms = workflowPermissions({ contents: "write" })
  const readPerms = workflowPermissions({ contents: "read" })

  const common = `          config-repo: ${options.configRepo}
          config-ref: ${configRef}
          plugins: '${plugins}'`

  const watchdog = `concurrency:
  group: opencode-\${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: true
`

  return [
    {
      path: ".github/workflows/opencode-review.yml",
      content: `name: OpenCode Review
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

permissions:
${readPerms}

${watchdog}
jobs:
  review:
    if: github.event.pull_request.draft == false
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          ref: \${{ github.event.pull_request.head.sha }}
      - uses: eduardo191-star/opencode-actions@${actionRef}
        with:
          event: pull_request
          github-token: \${{ secrets.GITHUB_TOKEN }}
${common}
${APP_CREDENTIAL_WITH}
        env:
          FREEPI_JWT: \${{ secrets.FREEPI_JWT }}
`,
    },
    {
      path: ".github/workflows/opencode-commands.yml",
      content: `name: OpenCode Commands
on:
  issue_comment:
    types: [created]

permissions:
${writePerms}

${watchdog}
jobs:
  command:
    if: |
      startsWith(github.event.comment.body, '/bot') ||
      contains(github.event.comment.body, '\\n/bot')
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          ref: \${{ github.event.issue.pull_request && format('refs/pull/{0}/head', github.event.issue.number) || github.event.repository.default_branch }}
          fetch-depth: 0
      - uses: eduardo191-star/opencode-actions@${actionRef}
        with:
          event: issue_comment
          github-token: \${{ secrets.GITHUB_TOKEN }}
${common}
${APP_CREDENTIAL_WITH}
        env:
          FREEPI_JWT: \${{ secrets.FREEPI_JWT }}
`,
    },
    {
      path: ".github/workflows/opencode-commits.yml",
      content: `name: OpenCode Commits
on:
  push:
    branches: [main, master]

permissions:
${writePerms}

jobs:
  commits:
    if: |
      github.event.deleted == false &&
      !contains(github.event.head_commit.message, '[skip commits]') &&
      !startsWith(github.event.head_commit.message, 'chore(install)')
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: eduardo191-star/opencode-actions@${actionRef}
        with:
          event: push
          github-token: \${{ secrets.GITHUB_TOKEN }}
${common}
${APP_CREDENTIAL_WITH}
        env:
          FREEPI_JWT: \${{ secrets.FREEPI_JWT }}
`,
    },
    {
      path: ".github/workflows/opencode-comments.yml",
      content: `name: OpenCode Comments
on:
  pull_request_review_comment:
    types: [created]

permissions:
${writePerms}

${watchdog}
jobs:
  comment:
    if: |
      contains(github.event.comment.body, '/bot') ||
      contains(github.event.comment.body, '/oc') ||
      contains(github.event.comment.body, '@bot') ||
      contains(github.event.comment.body, '@opencode') ||
      contains(github.event.comment.body, 'opencode-actions-bot-new')
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          ref: \${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
      - uses: eduardo191-star/opencode-actions@${actionRef}
        with:
          event: pull_request_review_comment
          github-token: \${{ secrets.GITHUB_TOKEN }}
${common}
${APP_CREDENTIAL_WITH}
        env:
          FREEPI_JWT: \${{ secrets.FREEPI_JWT }}
`,
    },
    {
      path: ".github/workflows/opencode-issues.yml",
      content: `name: OpenCode Issues
on:
  issues:
    types: [opened, reopened]

permissions:
${writePerms}

jobs:
  triage:
    if: github.event.issue.author_association != 'NONE'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: eduardo191-star/opencode-actions@${actionRef}
        with:
          event: issues
          mode: issues
          github-token: \${{ secrets.GITHUB_TOKEN }}
${common}
${APP_CREDENTIAL_WITH}
        env:
          FREEPI_JWT: \${{ secrets.FREEPI_JWT }}
`,
    },
  ]
}

export function repoFromEnvOr(o?: RepoRef): RepoRef {
  return o ?? repoFromEnv()
}
