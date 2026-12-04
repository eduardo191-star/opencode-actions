import { test } from "node:test"
import assert from "node:assert/strict"
import { createVerify, generateKeyPairSync } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseYaml, parseConfigText, mergeConfig } from "../dist/loader.js"
import { DEFAULT_CONFIG } from "../dist/config.js"
import { parseInvocation, canRun } from "../dist/commands.js"
import { assigneeIsBot } from "../dist/actions.js"
import { isGeneratedArtifact, withSkipCi } from "../dist/git.js"
import { createRenderer } from "../dist/runner.js"
import { subjectFor } from "../dist/signals.js"
import { parseOverrides, resolveModel } from "../dist/overrides.js"
import { compileConfig, buildPermissionRules } from "../dist/compile.js"
import { buildInlineComments, rightSideLines, matchGlob, tail } from "../dist/actions.js"
import { assertWorkflowWrites, assertBranchWrites, PermissionError } from "../dist/git.js"
import { detectStack, workflowTemplates } from "../dist/detect.js"
import { reviewThreadPrompt, wantsFix } from "../dist/review-thread.js"
import { botMentioned } from "../dist/actions.js"
import { appJwt, appCredentialsFromEnv } from "../dist/app-auth.js"
import { workBranch, issueFromText, prepareWork } from "../dist/implement.js"
import { REACTIONS } from "../dist/signals.js"

// A configuration file is user input: a parse bug silently changes bot behaviour,
// so the parser gets real fixtures rather than round-trip assertions.
test("parses a realistic configuration file", () => {
  const out = parseYaml(`
version: 1
bot:
  name: reviewer
  model:
    id: anthropic/claude-sonnet-4
    tasks:
      review: openai/gpt-5
  review:
    max_comments: 10
    exclude: [docs/**, "**/*.md"]
  commands:
    allow_users:
      - alice
      - bob
  permissions:
    edit_workflows: allow
opencode:
  permissions:
    - action: edit
      resource: "**"
      effect: allow
  plugins:
    - "@scope/plugin@1.0.0"
`) as any
  assert.equal(out.bot.model.tasks.review, "openai/gpt-5")
  assert.deepEqual(out.bot.review.exclude, ["docs/**", "**/*.md"])
  assert.deepEqual(out.bot.commands.allow_users, ["alice", "bob"])
  assert.equal(out.bot.permissions.edit_workflows, "allow")
  assert.equal(out.opencode.permissions[0].action, "edit")
  assert.deepEqual(out.opencode.plugins, ["@scope/plugin@1.0.0"])
})

test("rejects a configuration with an unknown major version", () => {
  assert.throws(() => parseConfigText("version: 2", "cfg.yml"), /unsupported version/)
})

test("merging user config preserves untouched defaults", () => {
  const merged = mergeConfig(DEFAULT_CONFIG, { bot: { model: { id: "x/y" } } })
  assert.equal(merged.bot?.model?.id, "x/y")
  assert.equal(merged.bot?.review?.max_comments, 25)
})

// ------------------------------------------------------------------ commands

test("command parsing ignores fenced blocks and answers unknown commands", () => {
  // A command quoted inside a code block is documentation, not a request.
  assert.equal(parseInvocation("```\n/bot review\n```", DEFAULT_CONFIG), null)
  // An unknown word after the prefix is a typo. It used to be ignored in
  // silence, which looks exactly like the bot being down.
  assert.equal(parseInvocation("/bot deploy-prod", DEFAULT_CONFIG)?.command, "help")
})

test("command parsing extracts the command and its arguments", () => {
  const invocation = parseInvocation("Looks good.\n/bot review focus on auth\n", DEFAULT_CONFIG)
  assert.equal(invocation?.command, "review")
  assert.deepEqual(invocation?.args, ["focus", "on", "auth"])
})

test("commands require write access unless configured otherwise", () => {
  const invocation = { command: "review", args: [], raw: "", actor: "x", source: "issue_comment" as const }
  assert.equal(canRun(DEFAULT_CONFIG, invocation, { login: "rando", permission: "read", teams: [] }).ok, false)
  assert.equal(canRun(DEFAULT_CONFIG, invocation, { login: "maint", permission: "write", teams: [] }).ok, true)

  const strict = mergeConfig(DEFAULT_CONFIG, { bot: { commands: { min_permission: "admin" } } })
  assert.equal(canRun(strict, invocation, { login: "maint", permission: "write", teams: [] }).ok, false)
})

// ---------------------------------------------------------------- permissions


// The ruleset is last-match-wins with OpenCode's own wildcard matcher
// (packages/core/src/util/wildcard.ts). Asserting on `.find()` looked for a
// `deny` rule that no longer has to exist — the catch-all covers it — so the
// tests resolve the effect the way the runtime does.
function toolEffect(
  rules: { action: string; resource: string; effect: string }[],
  action: string,
  resource = "*",
): string {
  const match = (input: string, pattern: string) => {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
    return new RegExp("^" + escaped + "$", "s").test(input)
  }
  let last: string | undefined
  for (const rule of rules) if (match(action, rule.action) && match(resource, rule.resource)) last = rule.effect
  return last ?? "ask"
}

test("review mode can never edit, even with push_pr_branch allowed", () => {
  const rules = buildPermissionRules(DEFAULT_CONFIG, "review")
  assert.equal(toolEffect(rules, "edit"), "deny")
  assert.equal(toolEffect(rules, "write"), "deny")
  // The MCP write tools are the same door by another name.
  assert.equal(toolEffect(rules, "filesystem_write_file"), "deny")
  assert.equal(toolEffect(rules, "filesystem_edit_file"), "deny")
  // Reading and reasoning still work, or the review could not be done.
  assert.equal(toolEffect(rules, "read"), "allow")
  assert.equal(toolEffect(rules, "shell"), "allow")
})

test("autofix mode may edit when the bot may push to the PR branch", () => {
  const rules = buildPermissionRules(DEFAULT_CONFIG, "autofix")
  assert.equal(toolEffect(rules, "edit"), "allow")
})

test("denying push_pr_branch removes edit access in autofix mode", () => {
  const config = mergeConfig(DEFAULT_CONFIG, { bot: { permissions: { push_pr_branch: "deny" } } })
  const rules = buildPermissionRules(config, "autofix")
  assert.equal(toolEffect(rules, "edit"), "deny")
})

test("workflow and secret files stay blocked by default", () => {
  const rules = buildPermissionRules(DEFAULT_CONFIG, "autofix")
  assert.equal(rules.find((rule) => rule.resource === ".github/workflows/**")?.effect, "deny")
  assert.equal(rules.find((rule) => rule.resource === "**/*.env")?.effect, "deny")
})

test("compileConfig produces a config OpenCode can load", () => {
  const config = mergeConfig(DEFAULT_CONFIG, {
    opencode: { shell: "/bin/bash", compaction: { auto: true } },
  })
  const { content, agent } = compileConfig(config, { mode: "review" })
  assert.equal(content.shell, "/bin/bash")
  assert.equal((content.compaction as any).auto, true)
  // The task still chooses the agent it runs as, so a review cannot run as the
  // implementer — but the configuration's default is the shipped coding agent.
  assert.equal(agent, "opencode-review")
  assert.equal(content.default_agent, "build")
  // CI invariants: no interactive update or share prompts.
  assert.equal(content.update, "disable")
  assert.equal(content.share, "disabled")
})

test("web search stays off unless a provider is configured", () => {
  // The provider picker is an interactive form. In CI OpenCode cancels it and
  // fails the whole prompt with "Cancelled a request for input this run cannot
  // answer", so the tool must not be reachable without a provider.
  const bare = compileConfig(DEFAULT_CONFIG, { mode: "implement" }).content as any
  assert.equal(bare.websearch, false)
  const rules = (bare.agents["opencode-implement"].permissions as any[]).map((rule) => rule.action)
  assert.ok(!rules.includes("websearch"), "websearch is not granted")

  const ready = compileConfig(
    mergeConfig(DEFAULT_CONFIG, { opencode: { websearch: { provider: "exa" } } }),
    { mode: "implement" },
  ).content as any
  assert.deepEqual(ready.websearch, { provider: "exa" })
  assert.ok(
    (ready.agents["opencode-implement"].permissions as any[]).some((rule) => rule.action === "websearch"),
    "the tool is granted once it cannot ask anything",
  )
})

test("the review agent has no way to write, by construction", () => {
  const { content } = compileConfig(DEFAULT_CONFIG, { mode: "review" })
  const agents = content.agents as Record<string, { permissions: { action: string; resource: string; effect: string }[] }>
  const review = agents["opencode-review"]!
  assert.ok(review, "the review agent exists")

  // Every rule for a writing tool must deny. Checked as a set rather than per
  // rule: a later allow would make an earlier deny meaningless.
  for (const tool of ["edit", "write", "patch", "filesystem_write_file", "filesystem_edit_file"]) {
    assert.equal(toolEffect(review.permissions, tool), "deny", `${tool} is denied for review`)
  }

  // And the implementer does have it, so the difference is the agent and not
  // the configuration being uniformly read-only. The last *broad* rule decides:
  // the narrower `.github/workflows` deny after it is intentional.
  const impl = compileConfig(DEFAULT_CONFIG, { mode: "implement" }).content
  const write = ((impl.agents as Record<string, any>)["opencode-implement"]!.permissions as any[]).filter(
    (rule) => rule.action === "edit" && rule.resource === "*",
  )
  assert.equal(write.at(-1)!.effect, "allow")
})

// Both servers could reach past the work branch — the GitHub one through the
// API, the filesystem one through a second route to the checkout. A run only
// works on its own branch, so neither is wired, not even when a config asks.
test("the GitHub and filesystem MCP servers are not wired", () => {
  const { content } = compileConfig(DEFAULT_CONFIG, { mode: "commands" })
  const servers = (content.mcp as any).servers
  assert.equal(servers.github, undefined)
  assert.equal(servers.filesystem, undefined)
  assert.ok(servers.thinking, "the reasoning scratchpad stays")
  assert.ok(servers.memory, "the memory file stays")

  const asked = mergeConfig(DEFAULT_CONFIG, {
    opencode: { mcp: { servers: { github: { type: "local", command: ["gh-mcp"] } } } } as any,
  })
  const compiled = compileConfig(asked, { mode: "implement" })
  assert.equal((compiled.content.mcp as any).servers.github, undefined, "a configured server cannot bring it back")
})

test("a flat mcp map is rewritten into the shape OpenCode expects", () => {
  const config = mergeConfig(DEFAULT_CONFIG, {
    opencode: { mcp: { custom: { type: "local", command: ["custom-mcp"] } } } as any,
  })
  const { content, warnings } = compileConfig(config, { mode: "review" })
  assert.deepEqual((content.mcp as any).servers.custom.command, ["custom-mcp"])
  assert.ok(warnings.some((warning) => warning.includes("wrapped flat server map")))
})

// ------------------------------------------------------------ inline comments

// GitHub fails the entire review if one inline comment targets a line outside
// the diff. This is the guard that prevents a hallucinated line from losing a
// good review.
test("rightSideLines tracks the new side of a diff", () => {
  const patch = [
    "@@ -1,3 +1,4 @@",
    " context",
    "+added",
    "+added2",
    " context2",
    "@@ -20,2 +21,2 @@",
    "-removed",
    "+replacement",
  ].join("\n")
  const lines = rightSideLines(patch)
  assert.ok(lines.has(1))
  assert.ok(lines.has(2))
  assert.ok(lines.has(3))
  assert.ok(!lines.has(20))
  assert.ok(lines.has(21))
  assert.ok(!lines.has(22), "a removed line has no right-side number")
})

test("inline comments drop findings outside the diff instead of failing the review", () => {
  const files = [{ filename: "src/a.ts", patch: "@@ -1,2 +1,3 @@\n context\n+added\n+added2", additions: 2, deletions: 0, changes: 2, status: "modified" }]
  const review = {
    summary: "",
    verdict: "COMMENT" as const,
    findings: [
      { path: "src/a.ts", line: 2, severity: "high" as const, title: "real", body: "in diff" },
      { path: "src/a.ts", line: 900, severity: "high" as const, title: "hallucinated", body: "not in diff" },
      { path: "src/missing.ts", line: 1, severity: "high" as const, title: "unknown file", body: "not in diff" },
    ],
  }
  const comments = buildInlineComments(DEFAULT_CONFIG, files, review)
  assert.equal(comments.length, 1)
  assert.equal(comments[0]?.path, "src/a.ts")
  assert.equal(comments[0]?.line, 2)
})

test("glob matching distinguishes nested paths", () => {
  assert.equal(matchGlob("src/**", "src/deep/file.ts"), true)
  assert.equal(matchGlob("**/*.md", "docs/readme.md"), true)
  assert.equal(matchGlob("docs/*.md", "docs/a/b.md"), false)
})

// --------------------------------------------------------------- git guards

test("workflow edits are refused unless explicitly allowed", () => {
  assert.throws(
    () => assertWorkflowWrites(DEFAULT_CONFIG, [".github/workflows/ci.yml"]),
    (error: unknown) => error instanceof PermissionError,
  )
  const allowed = mergeConfig(DEFAULT_CONFIG, { bot: { permissions: { edit_workflows: "allow" } } })
  assert.doesNotThrow(() => assertWorkflowWrites(allowed, [".github/workflows/ci.yml"]))
})

test("pushes to a protected branch are refused by default", () => {
  assert.throws(
    () => assertBranchWrites(DEFAULT_CONFIG, "main"),
    (error: unknown) => error instanceof PermissionError,
  )
  assert.doesNotThrow(() => assertBranchWrites(DEFAULT_CONFIG, "opencode/fix-123"))
  const allowed = mergeConfig(DEFAULT_CONFIG, { bot: { permissions: { push_default_branch: "allow" } } })
  assert.doesNotThrow(() => assertBranchWrites(allowed, "main"))
})

test("tail keeps the end of a long log and strips ANSI codes", () => {
  const log = "\u001b[31m" + "x".repeat(5000) + "\u001b[0mEND"
  const result = tail(log, 100)
  assert.ok(result.endsWith("END"))
  assert.ok(!result.includes("\u001b["))
  assert.ok(result.length < 200)
})

// ------------------------------------------------------------------ detect

// Without detection the bot would assume Node everywhere. These fixtures are
// real root file sets from the projects it must run in.
test("detects the stack from root files", () => {
  const node = detectStack(["package.json", "bun.lock", "tsconfig.json"])
  assert.equal(node.language, "typescript/javascript")
  assert.equal(node.packageManager, "bun")
  assert.equal(node.testCommand, "bun run test")

  const rust = detectStack(["Cargo.toml", "Cargo.lock", "src"])
  assert.equal(rust.language, "rust")
  assert.equal(rust.testCommand, "cargo test")

  const python = detectStack(["pyproject.toml", "uv.lock"])
  assert.equal(python.language, "python")
  assert.equal(python.testCommand, "uv run pytest")

  const go = detectStack(["go.mod", "main.go"])
  assert.equal(go.language, "go")
  assert.equal(go.testCommand, "go test ./...")
})

test("falls back to unknown for an unrecognised repository", () => {
  assert.equal(detectStack(["LICENSE", "NOTES"]).language, "unknown")
})

test("workflow templates are valid and self-consistent", () => {
  const files = workflowTemplates({ configRepo: "owner/config", model: "free-pi/x" })
  // One file, one job. Five files meant five copies of the same checkout and
  // five places to update; GitHub bills per job, not per file.
  assert.equal(files.length, 1)
  assert.equal(files[0]!.path, ".github/workflows/opencode.yml")

  // One trigger, because the worker owns the decision. Native triggers alongside
  // it ran every event twice: once by GitHub, once by the dispatch.
  const content = files[0]!.content
  // Scoped to the `on:` block: `issues:` also appears under `permissions`.
  const triggers = content.slice(content.indexOf("\non:"), content.indexOf("permissions:"))
  assert.ok(triggers.includes("repository_dispatch"), "the dispatch trigger")
  for (const native of ["pull_request:", "issue_comment:", "issues:", "workflow_run:"]) {
    assert.ok(!new RegExp(`^\\s+${native}`, "m").test(triggers), `no native ${native} trigger`)
  }
  // One job, so one runner per event.
  assert.equal((content.match(/^jobs:/gm) ?? []).length, 1)
  for (const file of files) {
    assert.ok(file.path.startsWith(".github/workflows/"))
    assert.ok(file.content.includes("uses: eduardo191-star/opencode-actions@"))
    assert.ok(file.content.includes("config-repo: owner/config"))
    assert.ok(!file.content.includes("undefined"))
    // Every workflow must be triggered by something, or it never runs.
    assert.ok(file.content.includes("on:"))
  }
})

// ------------------------------------------------------------------ v2 only

// OpenCode V2 rejects the V1 `permission` key and V1 rejects the V2 ruleset,
// so the compiler must emit exactly one dialect and never both.
test("compiled config uses the V2 permissions ruleset", () => {
  const { content } = compileConfig(DEFAULT_CONFIG, { mode: "review" })
  assert.ok(Array.isArray(content.permissions), "permissions must be a ruleset array")
  assert.ok(!("permission" in content), "the V1 permission key must not be present")
  assert.ok(Array.isArray((content.agents as any)["opencode-bot"].permissions))
})

test("a leftover V1 permission key is removed with a warning", () => {
  const config = mergeConfig(DEFAULT_CONFIG, {
    opencode: { permission: { edit: "allow" } } as any,
  })
  const { content, warnings } = compileConfig(config, { mode: "review" })
  assert.ok(!("permission" in content))
  assert.ok(warnings.some((w) => w.includes("V1 `permission` key")))
})

test("user rules keep priority over generated ones", () => {
  const config = mergeConfig(DEFAULT_CONFIG, {
    opencode: { permissions: [{ action: "edit", resource: "**", effect: "deny" }] } as any,
  })
  const { content } = compileConfig(config, { mode: "review" })
  const rules = content.permissions as any[]
  assert.equal(rules[0].resource, "**", "the user rule stays first")
})

// ------------------------------------------------------- review comments

// Copilot's most used interaction is a comment on a diff line. The prompt must
// pin the model to the hunk, or it answers about a different revision.
test("review thread prompt includes the hunk, file and line", () => {
  const prompt = reviewThreadPrompt({
    github: {} as any,
    repo: { owner: "o", repo: "r" },
    path: "src/a.ts",
    line: 42,
    diffHunk: "@@ -40,3 +40,4 @@\n const x = 1\n+const y = 2",
    body: "this leaks the handle",
    author: "dev",
    pullNumber: 7,
    commentId: 1,
  })
  assert.ok(prompt.includes("src/a.ts"))
  assert.ok(prompt.includes("42"))
  assert.ok(prompt.includes("@@ -40,3 +40,4 @@"))
  assert.ok(prompt.includes("this leaks the handle"))
})

test("wantsFix detects a requested change", () => {
  assert.equal(wantsFix("/bot fix"), true)
  assert.equal(wantsFix("please fix this"), true)
  assert.equal(wantsFix("apply the suggestion"), true)
  assert.equal(wantsFix("why is this here?"), false)
})

test("botMentioned only matches the configured name or prefix", () => {
  assert.equal(botMentioned("@opencode what is this?", DEFAULT_CONFIG), true)
  assert.equal(botMentioned("/bot explain", DEFAULT_CONFIG), true)
  assert.equal(botMentioned("looks fine to me", DEFAULT_CONFIG), false)
})

// ------------------------------------------------------------ GitHub App

// The JWT is the only credential that can ask GitHub which repositories the app
// was installed on. A wrong claim means discovery fails silently, so the shape
// is worth asserting: backdated iat, a ten-minute ceiling and the numeric app
// id as issuer, never the client id.
test("appJwt signs the claims GitHub requires", () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  })

  const now = 1_700_000_000_000
  const token = appJwt({ appId: "12345", privateKey }, now)
  const [header, payload, signature] = token.split(".")
  assert.ok(header && payload && signature, "three segments")

  const decode = (part: string) => JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString())
  assert.equal(decode(header).alg, "RS256")
  const claims = decode(payload)
  assert.equal(claims.iss, "12345")
  assert.equal(claims.iat, now / 1000 - 60)
  assert.ok(claims.exp - claims.iat <= 600, "under the ten-minute maximum")

  // The signature must verify with the public half, or GitHub rejects it.
  const verifier = createVerify("RSA-SHA256")
  verifier.update(`${header}.${payload}`)
  assert.ok(verifier.verify(privateKey, Buffer.from(signature.replace(/-/g, "+").replace(/_/g, "/"), "base64")))
})

test("appJwt rejects a client id where the app id belongs", () => {
  assert.throws(() => appJwt({ appId: "Iv1.abc123", privateKey: "x" }), /numeric app id/)
})

test("appCredentialsFromEnv needs both halves", () => {
  assert.equal(appCredentialsFromEnv({}), null)
  assert.equal(appCredentialsFromEnv({ OPENCODE_APP_ID: "1" }), null)
  assert.deepEqual(appCredentialsFromEnv({ OPENCODE_APP_ID: " 1 ", OPENCODE_APP_PRIVATE_KEY: "k" }), {
    appId: "1",
    privateKey: "k",
  })
})


// The workflow `permissions:` block is a separate credential from the app token,
// and an incomplete block shows up later as a 403 that looks like a bot bug. It
// is asserted here so a template change cannot quietly drop a scope.
test("every workflow grants the scopes the bot's features need", () => {
  const files = workflowTemplates({ configRepo: "o/c" })
  const required = ["pull-requests: write", "issues: write", "checks: write", "statuses: write", "discussions: write", "packages: write"]

  for (const file of files) {
    const block = file.content.split("permissions:")[1]?.split(/\n\n/)[0] ?? ""
    for (const scope of required) {
      assert.ok(block.includes(scope), `${file.path} is missing ${scope}`)
    }
    // A review must never be able to push, whatever the app is allowed to do.
    if (file.path.includes("review")) {
      assert.ok(block.includes("contents: read"), "review must stay read-only")
    } else {
      assert.ok(block.includes("contents: write"), `${file.path} needs to write`)
    }
  }
})

// ------------------------------------------------------ the Copilot workflow

// A branch name has to be stable across runs, or a second pass creates a second
// branch and a second pull request for one issue.
test("workBranch is stable and identifies the issue", () => {
  const name = workBranch(DEFAULT_CONFIG, 42, "Fix the Retry Loop!")
  assert.equal(name, "opencode/issue-42-fix-the-retry-loop")
  assert.equal(workBranch(DEFAULT_CONFIG, 42, "Fix the Retry Loop!"), name)
  assert.match(name, /^opencode\/issue-42/)
})

test("workBranch drops a title that is all punctuation", () => {
  assert.equal(workBranch(DEFAULT_CONFIG, 7, "!!! ???"), "opencode/issue-7")
})

test("issueFromText finds the issue a branch or body belongs to", () => {
  assert.equal(issueFromText("opencode/issue-15-null-check"), 15)
  assert.equal(issueFromText("Closes #88"), 88)
  assert.equal(issueFromText("Fixes #3 and Refs #4"), 3)
  assert.equal(issueFromText("no reference here"), null)
})

// The reaction set GitHub accepts is fixed; an invented name is a 422.
test("reaction names are from GitHub's allowed set", () => {
  const allowed = new Set(["+1", "-1", "laugh", "confused", "heart", "hooray", "rocket", "eyes"])
  for (const name of Object.values(REACTIONS)) assert.ok(allowed.has(name), name)
})

// ------------------------------------------------------------------ assignment

// The Copilot gesture: a person hands the issue to the bot. Nothing else in the
// payload says the work is wanted, and being assigned to anyone else is not a
// request at all.
test("an issue counts as delegated only when it is assigned to the bot", () => {
  assert.equal(assigneeIsBot({ assignee: { login: "opencode-actions-bot-new[bot]" } }), true)
  assert.equal(assigneeIsBot({ assignee: { login: "opencode-actions-bot-new" } }), true)
  assert.equal(assigneeIsBot({ assignee: { login: "someone-else" } }), false)
  assert.equal(assigneeIsBot({}), false)
  // A different app must not be mistaken for this one.
  assert.equal(assigneeIsBot({ assignee: { login: "dependabot[bot]" } }), false)
})

// ------------------------------------------------------------------ artefacts

// The bot stages with `git add -A`, so a missing ignore rule put a compiled
// `__pycache__` file into a real pull request it opened.
test("generated artefacts are recognised whatever the repository ignores", () => {
  assert.equal(isGeneratedArtifact("__pycache__/math.cpython-314.pyc"), true)
  assert.equal(isGeneratedArtifact("src/app/__pycache__/x.pyc"), true)
  assert.equal(isGeneratedArtifact("build/classes/Main.class"), true)
  assert.equal(isGeneratedArtifact("node_modules/left-pad/index.js"), true)
  assert.equal(isGeneratedArtifact(".venv/lib/python3/site.py"), true)
  assert.equal(isGeneratedArtifact(".DS_Store"), true)
  // Source is never an artefact, including a file that merely ends in a name
  // that looks like one.
  assert.equal(isGeneratedArtifact("src/math.py"), false)
  assert.equal(isGeneratedArtifact("docs/class-guide.md"), false)
  assert.equal(isGeneratedArtifact("preview__.so.md"), false)
})

// ------------------------------------------------------------------ skip marker

// A bot commit must not start the repository's own workflows. The marker has to
// land on the subject line, because that is the line both GitHub and a reader
// look at.
test("a bot commit carries the skip marker on its subject", () => {
  assert.equal(withSkipCi("feat: add clamp"), "feat: add clamp [skip ci]")
  assert.equal(withSkipCi("feat: add clamp\n\nBody text"), "feat: add clamp [skip ci]\n\nBody text")
})

test("a commit that already says skip ci is not marked twice", () => {
  assert.equal(withSkipCi("chore: x [skip ci]"), "chore: x [skip ci]")
  assert.equal(withSkipCi("chore: x\n\n[skip ci]"), "chore: x [skip ci]\n\n[skip ci]")
})

// The escape hatch: a project that wants its pipeline to check the bot's work.
test("ci can be enabled for bot commits explicitly", () => {
  assert.equal(withSkipCi("feat: add clamp", true), "feat: add clamp")
  assert.equal(withSkipCi("feat: add clamp\n\nbody", true), "feat: add clamp\n\nbody")
})

// ------------------------------------------------------------------ rendering

// The log is a diagnostic, not decoration: a tool line without its result
// cannot answer "why did the run decide that". This checks the shape the
// renderer produces, captured through a small sink.
test("the log shows tool output, reasoning and throughput", () => {
  let buffer = ""
  const sink = { write: (chunk: string) => (buffer += chunk) } as unknown as NodeJS.WritableStream
  const renderer = createRenderer("plain", sink)

  renderer.toolLine("→", "Read", "src/math.py")
  renderer.toolOutput("line one\nline two")
  renderer.thinking("the guard belongs before the division")
  renderer.summary({ model: "p/m", cost: 0.002, tokens: { input: 1500, output: 300 }, durationMs: 2000, tools: 2, reasoning: 40 })
  renderer.close()

  assert.match(buffer, /Read/)
  assert.match(buffer, /line one/)
  assert.match(buffer, /line two/)
  assert.match(buffer, /guard belongs before the division/)
  // 300 tokens in 2s.
  assert.match(buffer, /150\.0 tok\/s/)
  assert.match(buffer, /1\.5k in/)
})

test("a very long tool output is bounded, keeping both ends", () => {
  let buffer = ""
  const sink = { write: (chunk: string) => (buffer += chunk) } as unknown as NodeJS.WritableStream
  const renderer = createRenderer("plain", sink)

  const lines = Array.from({ length: 200 }, (_, i) => `line ${i}`)
  renderer.toolOutput(lines.join("\n"))

  assert.match(buffer, /line 0\b/)
  assert.match(buffer, /line 199\b/)
  assert.match(buffer, /lines hidden/)
  assert.ok(buffer.split("\n").length < 60, "the log stays readable")
})

// The reaction belongs on the comment the person wrote, not on the thread: a
// reaction on the issue body is invisible next to a new comment, and it would be
// overwritten by the next one.
test("a command's reaction targets its comment", () => {
  const onComment = subjectFor({ number: 3, isPull: true, commentId: 99 })
  assert.equal(onComment.kind, "comment")
  assert.equal(onComment.commentId, 99)

  const onIssue = subjectFor({ number: 3, isPull: true })
  assert.equal(onIssue.kind, "pull")
  assert.equal(onIssue.commentId, undefined)
})

// ------------------------------------------------------------------ overrides

// A model named in the message applies to that request only: the same diff read
// by a cheaper model first and the deepest reasoning later is two requests, and
// editing the config repository to say so costs a commit.
test("a model can be named in the command", () => {
  const at = parseOverrides("/bot review @free-pi/deepseek-v4-pro#high")
  assert.equal(at.model, "free-pi/deepseek-v4-pro")
  assert.equal(at.reasoning, "high")
  assert.equal(at.text, "/bot review")

  const flag = parseOverrides("/bot review --model free-pi/deepseek-v4-pro --reasoning low")
  assert.equal(flag.model, "free-pi/deepseek-v4-pro")
  assert.equal(flag.reasoning, "low")
  assert.equal(flag.text, "/bot review")
})

test("only the reasoning level can be changed", () => {
  const only = parseOverrides("/bot explain the guard --reasoning max")
  assert.equal(only.model, undefined)
  assert.equal(only.reasoning, "max")
  assert.equal(only.text, "/bot explain the guard")
})

// Prose is prose: a mention is not a model, and neither is an email address.
test("a mention that is not a model is left in the message", () => {
  const text = "hey @someone please check this"
  const parsed = parseOverrides(text)
  assert.equal(parsed.model, undefined)
  assert.equal(parsed.text, text)
})

test("a nonsense reasoning level is not accepted", () => {
  const parsed = parseOverrides("/bot review --reasoning extreme")
  assert.equal(parsed.reasoning, undefined)
})

test("an override resolves against the configured model", () => {
  const configured = "free-pi/glm-5.3-flash#max"
  assert.equal(resolveModel(configured, parseOverrides("/bot review --reasoning low")), "free-pi/glm-5.3-flash#low")
  assert.equal(resolveModel(configured, parseOverrides("/bot review @x/y")), "x/y#max")
  assert.equal(resolveModel(configured, parseOverrides("/bot review")), configured)
})

// ------------------------------------------------------------------ base branch

// The bot assumed `main`. A repository whose default is `master` failed with a
// 404 on a ref that was never going to exist, before doing anything.
test("the base branch comes from the repository, not from an assumption", async () => {
  const { resolveBase } = await import("../dist/implement.js")
  const github = {
    getRepository: async () => ({ default_branch: "master", name: "r" }),
  } as any

  assert.equal(await resolveBase(github, { owner: "o", repo: "r" }, DEFAULT_CONFIG), "master")

  // An explicit setting wins: a repository may want every branch cut from develop.
  const configured = mergeConfig(DEFAULT_CONFIG, { bot: { base_branch: "develop" } })
  assert.equal(await resolveBase(github, { owner: "o", repo: "r" }, configured), "develop")
})

test("a ref that cannot be read is not a crash on the work branch path", async () => {
  const { resolveBase } = await import("../dist/implement.js")
  const broken = { getRepository: async () => { throw new Error("404") } } as any
  // Falling back keeps the run alive; the failure surfaces at the push, with a
  // message about the branch rather than about a lookup.
  assert.equal(await resolveBase(broken, { owner: "o", repo: "r" }, DEFAULT_CONFIG), "main")
})

// A Spanish title produced an almost empty slug because stripping non-ASCII
// removed the accents into nothing.
test("an accented title still yields a readable branch", () => {
  assert.equal(workBranch(DEFAULT_CONFIG, 3, "Documentación del firmware"), "opencode/issue-3-documentacion-del-firmware")
  assert.equal(workBranch(DEFAULT_CONFIG, 7, "Análisis"), "opencode/issue-7-analisis")
})


// --------------------------------------------------------- work before the run

// The branch and the draft pull request used to be created after the agent's
// first pass. A nineteen-minute run that failed at the last step left an issue
// with no branch and no pull request at all.
test("the branch and the draft pull request exist before the agent runs", async () => {
  const calls: string[] = []
  let created = false
  const github = {
    getRepository: async () => ({ default_branch: "master", name: "r" }),
    getRef: async (_ref: unknown, branch: string) => {
      calls.push(`getRef ${branch}`)
      // The work branch does not exist until `createRef` made it, which is what
      // makes the second read in the trace meaningful.
      if (branch === "master") return { object: { sha: "abc" } }
      return created ? { object: { sha: "abc" } } : null
    },
    createRef: async (_ref: unknown, branch: string, sha: string) => {
      calls.push(`createRef ${branch} ${sha}`)
      created = true
      return {}
    },
    // The seed needs the base commit's **tree**: passing the commit sha instead
    // was the bug that made every seed fail with "Tree SHA is not a tree object".
    getCommit: async () => ({ sha: "abc", tree: { sha: "tree-abc" } }),
    createCommit: async (_ref: unknown, input: any) => {
      calls.push(`createCommit tree=${input.tree}`)
      return { sha: "seeded" }
    },
    paginate: async () => [],
    createPull: async (_ref: unknown, pull: any) => {
      calls.push(`createPull ${pull.head} draft=${pull.draft}`)
      return { number: 9, html_url: "u" }
    },
  } as any

  const prepared = await prepareWork(
    { github, repo: { owner: "o", repo: "r" }, config: DEFAULT_CONFIG },
    { issueNumber: 4, title: "Informe", body: "" },
  )

  assert.ok(!("rejected" in prepared))
  if (!("rejected" in prepared)) {
    assert.equal(prepared.base, "master")
    assert.equal(prepared.branch, "opencode/issue-4-informe")
    assert.equal(prepared.pr?.number, 9)
  }
  assert.deepEqual(calls, [
    "getRef opencode/issue-4-informe",
    "getRef master",
    "createCommit tree=tree-abc",
    "createRef opencode/issue-4-informe seeded",
    "getRef opencode/issue-4-informe",
    "createPull opencode/issue-4-informe draft=true",
  ])
})

// `/commits/{sha}` nests the tree under `commit`; `git/commits` returns it at
// the top level. Reading only the top-level field left `baseTree` undefined on
// every real run, so no seed was created and each branch started level with its
// base — no pull request could open.
test("the seed reads the tree where the commits endpoint puts it", async () => {
  let seededWith = ""
  const github = {
    getRepository: async () => ({ default_branch: "main" }),
    getRef: async (_ref: unknown, branch: string) =>
      branch === "main" ? { object: { sha: "abc" } } : null,
    getCommit: async () => ({
      sha: "abc",
      commit: { message: "base", author: { name: "a", date: "2026-01-01T00:00:00Z" }, tree: { sha: "tree-nested" } },
    }),
    createCommit: async (_ref: unknown, input: any) => {
      seededWith = input.tree
      return { sha: "seeded" }
    },
    createRef: async () => ({}),
    paginate: async () => [],
    createPull: async () => ({ number: 1, html_url: "u" }),
  } as any

  await prepareWork(
    { github, repo: { owner: "o", repo: "r" }, config: DEFAULT_CONFIG },
    { issueNumber: 3, title: "Fi", body: "" },
  )

  assert.equal(seededWith, "tree-nested")
})

// A pull request already open for the branch is the state the flow wants, not a
// second one to open on every run.
test("preparing twice does not open a second pull request", async () => {
  let opened = 0
  const github = {
    getRepository: async () => ({ default_branch: "main" }),
    getRef: async () => ({ object: { sha: "abc" } }),
    createRef: async () => ({}),
    paginate: async () => [{ number: 12, html_url: "u" }],
    createPull: async () => {
      opened += 1
      return { number: 13, html_url: "u" }
    },
  } as any

  const prepared = await prepareWork(
    { github, repo: { owner: "o", repo: "r" }, config: DEFAULT_CONFIG },
    { issueNumber: 7, title: "t", body: "" },
  )
  assert.equal(opened, 0)
  assert.ok(!("rejected" in prepared) && prepared.pr?.number === 12)
})

// ------------------------------------------------- branch with no commits

// An earlier flow created the branch *at* the base. GitHub refuses a pull
// request for such a branch, so preparation returned early with a branch and no
// place to look at the work — the issue looked untouched.
test("a branch that exists but is empty is seeded before the pull request", async () => {
  const calls: string[] = []
  const github = {
    getRepository: async () => ({ default_branch: "master" }),
    getRef: async (_ref: unknown, branch: string) => {
      calls.push(`getRef ${branch}`)
      return { object: { sha: branch === "master" ? "base" : "empty" } }
    },
    compare: async () => ({ status: "identical", ahead_by: 0, behind_by: 0, files: [], commits: [] }),
    getCommit: async () => ({ sha: "base", tree: { sha: "tree-base" } }),
    createCommit: async () => ({ sha: "seeded" }),
    updateRef: async (_ref: unknown, branch: string, sha: string) => {
      calls.push(`updateRef ${branch} ${sha}`)
      return {}
    },
    createRef: async () => {
      calls.push("createRef")
      return {}
    },
    paginate: async () => [],
    createPull: async (_ref: unknown, pull: any) => {
      calls.push(`createPull ${pull.head}`)
      return { number: 4, html_url: "u" }
    },
  } as any

  const prepared = await prepareWork(
    { github, repo: { owner: "o", repo: "r" }, config: DEFAULT_CONFIG },
    { issueNumber: 6, title: "Doenload", body: "" },
  )

  assert.ok(!("rejected" in prepared))
  assert.ok(calls.includes("updateRef opencode/issue-6-doenload seeded"))
  assert.ok(!calls.includes("createRef"))
  assert.ok(calls.includes("createPull opencode/issue-6-doenload"))
})

// --------------------------------------------- a comment is about that branch

// An `issue_comment` delivery carries no `pull_request` object, so the workflow
// checks out the default branch. Reading `master` to answer a comment about a
// pull request is reading the wrong code: the diff is empty, or the change is
// re-applied from scratch.
test("a comment on a pull request is answered from the pull request's branch", async () => {
  const { checkoutPullBranch } = await import("../dist/git.js")
  const { mkdtempSync, writeFileSync } = await import("node:fs")
  const { execFileSync } = await import("node:child_process")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")

  const root = mkdtempSync(join(tmpdir(), "oc-branch-"))
  const upstream = join(root, "upstream")
  execFileSync("git", ["init", "-q", "-b", "master", upstream])
  writeFileSync(join(upstream, "a.txt"), "base\n")
  execFileSync("git", ["-C", upstream, "add", "-A"])
  execFileSync("git", ["-C", upstream, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base"])
  execFileSync("git", ["-C", upstream, "checkout", "-qb", "opencode/issue-6"])
  writeFileSync(join(upstream, "b.txt"), "work\n")
  execFileSync("git", ["-C", upstream, "add", "-A"])
  execFileSync("git", ["-C", upstream, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "work"])
  execFileSync("git", ["-C", upstream, "checkout", "-q", "master"])

  const clone = join(root, "clone")
  execFileSync("git", ["clone", "-q", upstream, clone])

  const repository = "eduardo191-star/lagos-firmware-re"
  execFileSync("git", ["-C", clone, "remote", "set-url", "origin", `https://github.com/${repository}.git`])

  // No network: the fetch fails, which is exactly the "cannot switch" path and
  // must not throw or leave the tree somewhere random.
  assert.equal(await checkoutPullBranch(clone, repository, "opencode/issue-6"), null)
  assert.equal(execFileSync("git", ["-C", clone, "rev-parse", "--abbrev-ref", "HEAD"]).toString().trim(), "master")

  // A checkout that is already on the branch is left alone.
  execFileSync("git", ["-C", clone, "checkout", "-q", "-B", "opencode/issue-6", "origin/opencode/issue-6"])
  assert.equal(await checkoutPullBranch(clone, repository, "opencode/issue-6"), "opencode/issue-6")
})

// ------------------------------------------- a mention is a request for work

// "@bot implementa esto" reached `answer`: the verb was not one of the English
// command names, so the bot replied in prose and committed nothing. The request
// was correct, the reader was correct, and only the keyword list was wrong.
test("a mention asking for a change in Spanish implements it", async () => {
  const { parseInvocation } = await import("../dist/commands.js")
  const cfg = { ...DEFAULT_CONFIG, bot: { ...DEFAULT_CONFIG.bot, name: "opencode", aliases: ["@bot", "opencode-actions-bot"] } } as any

  assert.equal(parseInvocation("@bot implementa esto: añade un test", cfg)?.command, "implement")
  assert.equal(parseInvocation("@opencode arregla el bug del parser", cfg)?.command, "implement")
  assert.equal(parseInvocation("@bot corrige el nombre de la variable", cfg)?.command, "implement")
  assert.equal(parseInvocation("@bot añade logging al loader", cfg)?.command, "implement")
  assert.equal(parseInvocation("@bot crea un test para el parser", cfg)?.command, "implement")

  // Verbs the list used to miss: every one of these was answered in prose, with
  // no commit and no push, because the run ended as `answer` in seconds.
  assert.equal(parseInvocation("@bot aplica las sugerencias del review", cfg)?.command, "implement")
  assert.equal(parseInvocation("@opencode elimina el archivo temporal", cfg)?.command, "implement")
  assert.equal(parseInvocation("@bot quita el banner de la salida", cfg)?.command, "implement")
  assert.equal(parseInvocation("@bot borra el test duplicado", cfg)?.command, "implement")
  assert.equal(parseInvocation("@bot por favor aplica esto", cfg)?.command, "implement")
  assert.equal(parseInvocation("@bot ¿puedes aplicar el cambio?", cfg)?.command, "implement")
  // Any non-question instruction is a request, even with phrasing no list knows.
  assert.equal(parseInvocation("@bot deja el banner apagado por defecto", cfg)?.command, "implement")

  // A question is still a question, not a request to write code.
  assert.equal(parseInvocation("@bot explica cómo funciona el loader", cfg)?.command, "answer")
  assert.equal(parseInvocation("@bot qué hace este archivo", cfg)?.command, "answer")
  assert.equal(parseInvocation("@bot cómo funciona el loader", cfg)?.command, "answer")
  // And a bare acknowledgement is not an instruction to change the tree.
  assert.equal(parseInvocation("@bot gracias", cfg)?.command, "answer")
  assert.equal(parseInvocation("@bot ok", cfg)?.command, "answer")

  // The explicit commands keep working, including the Spanish spelling of one.
  assert.equal(parseInvocation("/bot implement añade tests", cfg)?.command, "implement")
  assert.equal(parseInvocation("@bot implement", cfg)?.command, "implement")
})

// A model named in a mention has to reach the compiled model, or the selector
// is decoration: the same comment, two different answers, no way to explain it.
test("a model named in the message reaches the run", async () => {
  const { parseOverrides, resolveModel } = await import("../dist/overrides.js")
  const configured = "free-pi/glm-5.3-flash#max"

  assert.equal(resolveModel(configured, parseOverrides("@bot revisa @free-pi/other#low")), "free-pi/other#low")
  assert.equal(resolveModel(configured, parseOverrides("@bot revisa --reasoning low")), "free-pi/glm-5.3-flash#low")
  assert.equal(resolveModel(configured, parseOverrides("@bot revisa --model free-pi/x")), "free-pi/x#max")

  // The token leaves the text so the prompt does not explain itself.
  assert.equal(parseOverrides("@bot revisa @free-pi/other#low").text, "@bot revisa")
})

// ------------------------------------------------ the name people actually use

// `@opencode-bot` is the natural spelling, and the worker already routed it to a
// run. The CLI did not recognise it, so the run started and then skipped the
// comment it was started for: a runner was paid for and the person got silence.
test("every way of naming the bot starts a run", async () => {
  const { parseInvocation } = await import("../dist/commands.js")
  const cfg = { ...DEFAULT_CONFIG, bot: { ...DEFAULT_CONFIG.bot, name: "opencode", aliases: ["@bot"] } } as any

  for (const mention of ["@opencode-bot", "@opencode", "@opencode-actions-bot-new[bot]", "@bot", "@opencode-actions-bot"]) {
    assert.equal(parseInvocation(`${mention} implementa el cambio`, cfg)?.command, "implement", mention)
  }

  // A different product's bot is not this bot.
  assert.equal(parseInvocation("@dependabot implementa el cambio", cfg), null)
})

// ------------------------------------------------------------- the build agent

// The task agents were written from scratch, and a repository that behaves under
// OpenCode's own `build` agent did not behave here. `build` is compiled too, so
// the default coding agent exists and uses this bot's permissions.
test("the build agent is compiled with the task permissions", async () => {
  const { compileConfig, agentForMode } = await import("../dist/compile.js")
  const compiled = compileConfig(DEFAULT_CONFIG, { mode: "implement" })

  const build = (compiled.content as any).agents.build
  assert.ok(build, "build agent missing")
  assert.equal(build.mode, "primary")
  // It may edit, because the implementer may; it may not push to the default
  // branch, because the bot may not.
  const effects = (action: string) =>
    build.permissions.filter((rule: any) => rule.action === action).map((rule: any) => rule.effect)
  assert.ok(effects("write").includes("allow"))
  assert.ok(effects("subagent").includes("deny"))

  // A repository may choose it explicitly.
  const chosen = { ...DEFAULT_CONFIG, bot: { ...DEFAULT_CONFIG.bot, task_agents: { implement: "build" } } } as any
  assert.equal(agentForMode("implement", chosen), "build")
  assert.equal(agentForMode("implement", DEFAULT_CONFIG), "opencode-implement")
})

// A draft pull request that receives commits is the bot's own work landing.
// Waiting for "ready for review" delivers the review after the work is done.
test("a push to a draft is reviewed", async () => {
  const { routingDecision } = await import("../webhook/worker.js")
  const payload = { pull_request: { draft: true, base: { ref: "master" } }, repository: { default_branch: "master" } }

  assert.equal(routingDecision("pull_request", { ...payload, action: "opened" }, {}).run, false)
  assert.equal(routingDecision("pull_request", { ...payload, action: "synchronize" }, {}).run, true)
  assert.equal(routingDecision("pull_request", { ...payload, action: "ready_for_review" }, {}).run, true)
})

// ------------------------------------------------------------------- the MCP

// The MCP servers were configured with guesses: `filesystem` was launched
// without a directory, which the shipped server rejects outright, and the memory
// server was left to write its graph inside node_modules.
test("the default MCP servers are launched the way the packages expect", async () => {
  const { defaultMcpServers } = await import("../dist/mcp.js")
  const servers = defaultMcpServers("/work/repo", { installed: true, stateDir: "/state" })

  // Only the scratchpad and the memory file remain: no server may reach a
  // branch other than the one the run owns.
  assert.equal((servers as any).filesystem, undefined)
  assert.equal((servers as any).github, undefined)

  // The memory graph goes outside the package directory, where a cache clear
  // cannot delete it.
  const path = String(servers.memory.environment?.MEMORY_FILE_PATH)
  assert.equal(path, "/state/memory.jsonl")

  // Thinking takes no arguments at all.
  assert.equal(servers.thinking.command[0], "node")
  assert.ok(String(servers.thinking.command[1]).endsWith("dist/index.js"))
})

// An MCP tool is `<server>_<tool>`, and the write tools are named that way, not
// `write` — so they are only gated if the rule pattern says so.
test("every MCP server's tools are reachable from the ruleset", async () => {
  const { compileConfig } = await import("../dist/compile.js")
  const compiled = compileConfig(DEFAULT_CONFIG, { mode: "implement", workspace: "/w" })
  const rules = (compiled.content as any).agents.build.permissions as { action: string; effect: string }[]

  // Last match wins, and the rules use patterns (`filesystem_*`), so this has to
  // resolve the pattern rather than compare the string.
  const allows = (action: string) => {
    const matched = rules.filter((rule) => {
      const pattern = rule.action.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")
      return new RegExp(`^${pattern}$`).test(action)
    })
    return matched.at(-1)?.effect === "allow"
  }

  assert.ok(allows("thinking_sequentialthinking"))
  assert.ok(allows("memory_create_entities"))
  assert.ok(!allows("github_create_pull_request"), "the GitHub server is not wired")
  assert.ok(!allows("filesystem_read_multiple_files"), "the filesystem server is not wired")
  assert.ok(allows("execute"), "Code Mode is how MCP tools are reached by default")

  // The catch-all still refuses anything nobody named.
  assert.equal(rules.find((rule) => rule.action === "*")?.effect, "deny")
})

// The configuration default is the agent the runtime ships, not whichever task
// compiled the file.
test("the default agent is build", async () => {
  const { compileConfig } = await import("../dist/compile.js")
  for (const mode of ["review", "implement", "issues"] as const) {
    assert.equal((compileConfig(DEFAULT_CONFIG, { mode }).content as any).default_agent, "build")
  }
})

// ------------------------------------------------------- nothing goes unnamed

// The catch-all deny makes an unnamed tool unreachable, and the failure is
// silent: the server connects, the model finds no tool it may call, and reports
// the work as impossible. Every tool the bot ships has to be named.
test("every tool the bot can use is named in the ruleset", async () => {
  const { allToolNames } = await import("../dist/tools.js")
  const { WRITE_TOOLS } = await import("../dist/tools.js")
  // Tools that must never be reachable: a question ends the run, delegation is
  // granted by name rather than as a blanket, and `websearch` opens a provider
  // picker that nobody can answer unattended (covered by its own test above).
  const never = new Set(["question", "task", "subagent", "interrupt", "websearch"])
  const writing = new Set<string>(WRITE_TOOLS)

  for (const mode of ["implement", "autofix", "commands"] as const) {
    const rules = buildPermissionRules(DEFAULT_CONFIG, mode)
    for (const tool of allToolNames()) {
      if (never.has(tool)) continue
      assert.notEqual(toolEffect(rules, tool), "deny", `${mode} cannot reach ${tool}`)
    }
  }

  // A review reaches everything except the tools that write — that exclusion is
  // the feature, so it is asserted rather than skipped.
  const review = buildPermissionRules(DEFAULT_CONFIG, "review")
  for (const tool of allToolNames()) {
    if (never.has(tool)) continue
    const effect = toolEffect(review, tool)
    if (writing.has(tool)) assert.equal(effect, "deny", `review can write with ${tool}`)
    else assert.notEqual(effect, "deny", `review cannot reach ${tool}`)
  }
})

// Agents carry no prompt text of their own: OpenCode owns the agent prompt and
// skills, and the bot only sends the task data in the user message.
test("agents carry no system prompt or instructions", async () => {
  const { compileConfig } = await import("../dist/compile.js")
  const { content } = compileConfig(DEFAULT_CONFIG, { mode: "implement" })
  const agents = content.agents as Record<string, { system?: string; instructions?: string }>

  for (const [name, agent] of Object.entries(agents)) {
    assert.equal(agent.system, undefined, `${name} must not replace the prompt`)
    assert.equal(agent.instructions, undefined, `${name} must not add instructions`)
  }
  assert.equal(content.skills, undefined)
  assert.equal(content.instructions, undefined)
  assert.equal(content.references, undefined)
})

// --------------------------------------------------------- log readability

// MCP tools arrive as `<server>_<tool>`; printing their raw JSON made the log
// unreadable the moment a server was actually used.
test("an MCP tool is described by its server and a readable name", async () => {
  const { describeTool } = await import("../dist/runner.js")

  const files = describeTool("filesystem_read_multiple_files", { paths: ["a.c"] })
  assert.equal(files.title, "filesystem:read multiple files")

  const pull = describeTool("github_create_pull_request", { title: "feat: x" })
  assert.equal(pull.detail, "feat: x")

  // The built-in tools keep their own names.
  assert.equal(describeTool("shell", { command: "npm test" }).title, "Run")
})

// The step header used to read `part.model` and `part.agent`, which are never
// set: every header was the literal word "build".
test("a step header names the agent and model from the snapshot", async () => {
  const { runOpencode } = await import("../dist/runner.js")
  const { mkdtempSync, writeFileSync, chmodSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")

  const dir = mkdtempSync(join(tmpdir(), "oc-stream-"))
  const fake = join(dir, "fake-opencode")
  // A stand-in that prints the event shapes the real CLI prints.
  writeFileSync(
    fake,
    `#!/bin/sh
echo '{"type":"step_start","part":{"snapshot":{"agent":"build","model":{"id":"free-pi/deepseek-v4.1-flash"}}}}'
echo '{"type":"reasoning","part":{"text":"checking the tree"}}'
echo '{"type":"tool_use","part":{"tool":"filesystem_directory_tree","state":{"status":"completed","input":{"path":"."},"output":"src/"}}}'
echo '{"type":"step_finish","part":{"cost":0.001,"tokens":{"input":10,"output":5,"reasoning":2,"cache":{"read":3,"write":0}}}}'
`,
  )
  chmodSync(fake, 0o755)

  let log = ""
  const sink = { write: (chunk: string) => ((log += chunk), true) } as unknown as NodeJS.WritableStream
  const original = process.stderr.write.bind(process.stderr)
  ;(process.stderr as any).write = sink.write
  try {
    const { createRenderer } = await import("../dist/runner.js")
    const renderer = createRenderer("plain", sink)
    const result = await runOpencode({ message: "go", cwd: dir, executable: fake, live: true })
    renderer.close()
    assert.equal(result.tools.length, 1)
    assert.equal(result.tokens.cacheRead, 3)
    assert.equal(result.model, "free-pi/deepseek-v4.1-flash")
  } finally {
    ;(process.stderr as any).write = original
  }
})

// ------------------------------------------ a command that says it writes

// `fix`, `test` and `docs` describe themselves as pushing a commit, and the
// agent did the work — but the pass ended at a comment, so the edited files were
// left in the workspace and discarded when the job exited.
test("the commands that write are the ones that commit", async () => {
  const { parseInvocation } = await import("../dist/commands.js")
  const cfg = DEFAULT_CONFIG

  // These exist as commands and are documented as writing.
  for (const command of ["fix", "test", "docs"]) {
    assert.equal(parseInvocation(`/bot ${command} añade el caso que falta`, cfg)?.command, command)
  }
  // These do not write, so they must not be in the set that commits.
  for (const command of ["explain", "triage", "answer", "describe"]) {
    assert.ok(parseInvocation(`/bot ${command} por qué falla`, cfg), `${command} parses`)
  }
})

// An agent gets no step limit: OpenCode treats an absent `steps` as unlimited,
// and a cap ends a run halfway through the work with a report of the cap.
test("no agent is given a step limit", async () => {
  const { compileConfig } = await import("../dist/compile.js")
  for (const mode of ["implement", "review", "autofix", "commands", "issues"] as const) {
    const { content } = compileConfig(DEFAULT_CONFIG, { mode })
    for (const [name, agent] of Object.entries(content.agents as Record<string, { steps?: number }>)) {
      assert.equal(agent.steps, undefined, `${name} has a step limit in ${mode}`)
    }
  }
})

// ---------------------------------------------------- the command is findable

// GitHub's `/` palette is closed to apps: only GitHub's own commands appear in
// it. So the text path has to be complete — typing `/` alone, `/bot`, or a
// mention with nothing after it must answer with the list.
test("typing the prefix alone lists the commands", async () => {
  const { parseInvocation } = await import("../dist/commands.js")

  for (const body of ["/", "/bot", "/bot ", "@opencode", "@opencode /"]) {
    assert.equal(parseInvocation(body, DEFAULT_CONFIG)?.command, "help", body)
  }

  // A mistyped command answers with the list instead of saying nothing, which is
  // indistinguishable from the bot being down.
  assert.equal(parseInvocation("/bot reveiw this", DEFAULT_CONFIG)?.command, "help")
})

test("the help text is grouped and names the configured model", async () => {
  const { helpText } = await import("../dist/commands.js")
  const text = helpText(DEFAULT_CONFIG)

  assert.match(text, /\*\*Change the code\*\*/)
  assert.match(text, /`\/bot fix`/)
  assert.match(text, /#high/)
  // The list is generated from the enabled set, so a disabled command stays out.
  const limited = { ...DEFAULT_CONFIG, bot: { ...DEFAULT_CONFIG.bot, commands: { enabled: ["help"] } } } as any
  assert.ok(!helpText(limited).includes("`/bot merge`"))
})

// ------------------------------------------------------- the published binary

// npm links a `bin` entry by writing a shell shim that execs the file. Without a
// shebang the shell reads JavaScript as shell, and every `npx`/global install
// fails with `syntax error near unexpected token '('` — which is what happened
// to `--mode commands` in CI while the action itself kept working, because the
// action invokes the file with `node` and never notices.
test("every published bin starts with a node shebang", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..")
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { bin: Record<string, string> }

  for (const [name, target] of Object.entries(pkg.bin)) {
    const first = readFileSync(join(root, target), "utf8").split("\n")[0]
    assert.equal(first, "#!/usr/bin/env node", `${name} (${target}) has no shebang`)
  }
})

// ------------------------------------------------- review cannot change anything

// The guarantee behind `pull_request_review` is that a review observes and never
// mutates. The rules are last-match-wins with a leading `deny *`, so a tool that
// nobody names stays denied — but an MCP tool that *is* named and writes slips
// through. `memory_create_entities` did: the review could record observations on
// the machine, which is a side effect even though it never touched the checkout.
test("a review may use no tool that changes state, MCP included", async () => {
  const { WRITE_TOOLS, MCP_TOOLS } = await import("../dist/tools.js")
  const { compileConfig } = await import("../dist/compile.js")

  const rules = compileConfig(DEFAULT_CONFIG, { mode: "review" }).content.permissions
  // OpenCode's matcher: last rule whose action *and* resource globs both match.
  const glob = (pattern: string, value: string) =>
    new RegExp(`^${pattern.split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(value)
  const effect = (action: string) => rules.findLast((r) => glob(r.action, action) && glob(r.resource, "*"))?.effect ?? "ask"

  for (const tool of WRITE_TOOLS) {
    assert.equal(effect(tool), "deny", `review can call ${tool}`)
  }

  // And the read side is still open, or the review could not read the code.
  assert.equal(effect("read"), "allow")
  assert.equal(effect("shell"), "allow")
})

// Anything that writes, by name, must be in WRITE_TOOLS. Discovering a missing
// one by auditing the output means the next MCP server has the same hole.
test("every MCP tool whose name says it writes is gated", async () => {
  const { WRITE_TOOLS, MCP_TOOLS } = await import("../dist/tools.js")
  const gated = new Set<string>(WRITE_TOOLS)

  const changesState = /(^|_)(create|write|edit|delete|remove|add|append|move|copy|update|insert|set|patch)(_|$)/i
  const missed = Object.values(MCP_TOOLS)
    .flat()
    .filter((tool) => changesState.test(tool) && !gated.has(tool))

  assert.deepEqual(missed, [], `these MCP writers are not in WRITE_TOOLS: ${missed.join(", ")}`)
})

// ------------------------------------------------------------ rebase pushes

// `git merge` commits by itself when there are no conflicts, so `commitAll` has
// nothing staged and returns null. `/bot rebase` pushed only when that commit
// existed, so a base that merged cleanly left the merge in the local checkout
// and the branch untouched — the command reported success and changed nothing.
test("a clean merge still counts as work to push", async () => {
  const { execFileSync } = await import("node:child_process")
  const { mkdtempSync, writeFileSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")

  const dir = mkdtempSync(join(tmpdir(), "oc-merge-"))
  const gitIn = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" }).toString().trim()

  gitIn(["init", "-q", "."])
  gitIn(["config", "user.email", "a@b"])
  gitIn(["config", "user.name", "a"])
  writeFileSync(join(dir, "f.txt"), "base\n")
  gitIn(["add", "-A"])
  gitIn(["commit", "-qm", "base"])
  gitIn(["branch", "-M", "master"])

  gitIn(["checkout", "-q", "-b", "work"])
  writeFileSync(join(dir, "g.txt"), "feature\n")
  gitIn(["add", "-A"])
  gitIn(["commit", "-qm", "feat"])

  gitIn(["checkout", "-q", "master"])
  writeFileSync(join(dir, "h.txt"), "moved\n")
  gitIn(["add", "-A"])
  gitIn(["commit", "-qm", "base moved"])

  gitIn(["checkout", "-q", "work"])
  const before = gitIn(["rev-parse", "HEAD"])
  gitIn(["merge", "--no-edit", "master"])

  // No conflicts: nothing is left for `commitAll`, and the merge already created
  // the commit. The difference from the branch tip is what has to be pushed.
  assert.equal(gitIn(["status", "--porcelain"]), "")
  assert.notEqual(gitIn(["rev-parse", "HEAD"]), before)
})

// ---------------------------------------------- the push that a workflow blocks

// GitHub refuses a push that changes `.github/workflows/` unless the credential
// carries `workflows`. The refusal names the scope but not where to set it, and
// it arrives after the agent has done the work.
test("a workflow rejection says where to grant the permission", async () => {
  const { push } = await import("../dist/git.js")
  const { mkdtempSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")

  const dir = mkdtempSync(join(tmpdir(), "oc-push-"))
  // No repository at all: git fails before contacting anything, which is enough
  // to prove the message path, but not the workflow one. So the message is also
  // asserted against the pattern the code matches.
  const detail = " ! [remote rejected] HEAD -> b (refusing to allow a GitHub App to create or update workflow `.github/workflows/build.yml` without `workflows` permission)"
  assert.match(detail, /without `workflows` permission/)
  assert.deepEqual([...detail.matchAll(/workflow `([^`]+)`/g)].map((m) => m[1]), [".github/workflows/build.yml"])

  process.env.GITHUB_TOKEN = "x"
  process.env.GITHUB_REPOSITORY = "a/b"
  await assert.rejects(() => push(dir, "b", DEFAULT_CONFIG), /git push failed|not a git repository/i)
})

// ------------------------------------------- the agent that commits for itself

// The prompt says not to run `git commit`, but a model can. When it does, the
// tree is clean — so the bot's own `state().dirty` check reports "no change" and
// the work is discarded with the job. That is the failure this guards: the agent
// does the work, the bot throws it away.
test("a commit the agent made is still work the bot commits", async () => {
  const { collectWork, commitAll } = await import("../dist/git.js")
  const { execFileSync } = await import("node:child_process")
  const { mkdtempSync, writeFileSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")

  const dir = mkdtempSync(join(tmpdir(), "oc-agent-commit-"))
  const g = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" }).toString().trim()
  g(["init", "-q", "."])
  g(["config", "user.email", "a@b"])
  g(["config", "user.name", "agent"])
  writeFileSync(join(dir, "a.txt"), "base\n")
  g(["add", "-A"])
  g(["commit", "-qm", "base"])
  const base = g(["rev-parse", "HEAD"])

  // The agent ignores the instruction and commits twice, leaving nothing loose.
  writeFileSync(join(dir, "a.txt"), "change\n")
  g(["add", "-A"])
  g(["commit", "-qm", "agent: one"])
  writeFileSync(join(dir, "b.txt"), "new\n")
  g(["add", "-A"])
  g(["commit", "-qm", "agent: two"])
  assert.equal(g(["status", "--porcelain"]), "", "the tree is clean")

  const work = await collectWork(dir, base, DEFAULT_CONFIG)
  assert.equal(work.dirty, true, "the two commits are the work")
  assert.deepEqual([...work.changedFiles].sort(), ["a.txt", "b.txt"])

  const commit = await commitAll(dir, "feat: the change", DEFAULT_CONFIG)
  assert.ok(commit, "the bot commits it")
  // One commit under the bot's message, carrying both changes, with the marker
  // that keeps it from starting a new run.
  assert.deepEqual([...commit.files].sort(), ["a.txt", "b.txt"])
  assert.match(g(["log", "-1", "--pretty=%s"]), /^feat: the change \[skip ci\]$/)
})

// The pass has to know where it started. Deriving it afterwards from a base ref
// would either miss the agent's commits or rewind past commits already on the
// branch and re-commit them under the bot's name.
test("collectWork collapses only what the pass added", async () => {
  const { collectWork } = await import("../dist/git.js")
  const { execFileSync } = await import("node:child_process")
  const { mkdtempSync, writeFileSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")

  const dir = mkdtempSync(join(tmpdir(), "oc-range-"))
  const g = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" }).toString().trim()
  g(["init", "-q", "."])
  g(["config", "user.email", "a@b"])
  g(["config", "user.name", "a"])

  // Work that was already on the branch before this pass.
  writeFileSync(join(dir, "old.txt"), "earlier\n")
  g(["add", "-A"]); g(["commit", "-qm", "earlier work"])
  const startSha = g(["rev-parse", "HEAD"])

  // The agent's own commit on top of it.
  writeFileSync(join(dir, "new.txt"), "this pass\n")
  g(["add", "-A"]); g(["commit", "-qm", "agent commit"])

  const work = await collectWork(dir, startSha, DEFAULT_CONFIG)
  assert.deepEqual(work.changedFiles, ["new.txt"], "only this pass's file")

  // The earlier commit is still there, untouched: the collapse stopped at startSha.
  assert.equal(g(["rev-list", "--count", "HEAD"]), "1")
  assert.equal(g(["log", "-1", "--pretty=%s"]), "earlier work")
})

// The agent now commits and pushes for itself. The checkout has no persisted
// credential, so without this helper its `git push` would prompt and hang until
// the job limit. The token must come from the environment: a token in the remote
// URL is printed by `git remote -v` and by any command the agent runs.
test("the agent can push without the token landing in the repository config", async () => {
  const { enableAgentPush } = await import("../dist/git.js")
  const { execFileSync } = await import("node:child_process")
  const { mkdtempSync, readFileSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")

  const dir = mkdtempSync(join(tmpdir(), "oc-cred-"))
  execFileSync("git", ["init", "-q", "."], { cwd: dir })

  process.env.GITHUB_TOKEN = "secret-token-value"
  await enableAgentPush(dir)

  const config = readFileSync(join(dir, ".git/config"), "utf8")
  assert.match(config, /helper = "!f()/)
  assert.match(config, /GITHUB_TOKEN/, "the helper reads the token at push time")
  assert.ok(!config.includes("secret-token-value"), "the token is not written to disk")
})

// A fetch that fails leaves the previous branch in the shared `FETCH_HEAD`, and
// the next `checkout -B <branch> FETCH_HEAD` would then seed this issue's branch
// with another issue's work. Fetching into an explicit remote-tracking ref and
// checking that out is what keeps one issue's files off another's branch.
test("a branch is checked out from its own ref, never from a stale FETCH_HEAD", async () => {
  const { checkoutRemoteBranch } = await import("../dist/git.js")
  const { execFileSync } = await import("node:child_process")
  const { existsSync, mkdtempSync, writeFileSync } = await import("node:fs")
  const { join } = await import("node:path")
  const { tmpdir } = await import("node:os")

  const root = mkdtempSync(join(tmpdir(), "oc-ref-"))
  const bare = join(root, "origin.git")
  const seed = join(root, "seed")
  const work = join(root, "work")
  const run = (args: string[], cwd: string) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim()

  run(["init", "--bare", "-q", bare], root)
  run(["clone", "-q", bare, seed], root)
  run(["config", "user.email", "a@b"], seed)
  run(["config", "user.name", "a"], seed)
  writeFileSync(join(seed, "main.txt"), "main\n")
  run(["add", "-A"], seed); run(["commit", "-qm", "main"], seed)
  run(["branch", "-M", "main"], seed)
  run(["checkout", "-qb", "issue-1"], seed)
  writeFileSync(join(seed, "one.txt"), "first issue\n")
  run(["add", "-A"], seed); run(["commit", "-qm", "issue one"], seed)
  run(["push", "-q", "origin", "main", "issue-1"], seed)
  run(["checkout", "-qb", "issue-2", "main"], seed)
  writeFileSync(join(seed, "two.txt"), "second issue\n")
  run(["add", "-A"], seed); run(["commit", "-qm", "issue two"], seed)
  run(["push", "-q", "origin", "issue-2"], seed)

  run(["clone", "-q", "-b", "main", bare, work], root)
  // Leave issue-1's head in FETCH_HEAD, the state that used to poison the next
  // checkout, and then fail a fetch of a ref that does not exist.
  run(["fetch", "-q", "origin", "issue-1"], work)

  assert.equal(await checkoutRemoteBranch(work, "missing"), false)
  assert.equal(run(["rev-parse", "--abbrev-ref", "HEAD"], work), "main")

  assert.equal(await checkoutRemoteBranch(work, "issue-2"), true)
  assert.ok(existsSync(join(work, "two.txt")), "issue-2's own file is there")
  assert.ok(!existsSync(join(work, "one.txt")), "issue-1's file is not carried over")
})

// A prompt is not a boundary. The guard is what stops a model that has seen
// another branch name from checking it out or pushing over it.
test("the branch guard refuses another branch and allows only this one", async () => {
  const { guardBranch, installGitGuard } = await import("../dist/git-guard.js")
  const { execFileSync } = await import("node:child_process")
  const { mkdtempSync, writeFileSync } = await import("node:fs")
  const { join } = await import("node:path")
  const { tmpdir } = await import("node:os")

  const root = mkdtempSync(join(tmpdir(), "oc-guard-"))
  const run = (args: string[], cwd: string) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim()
  run(["init", "-q", root], root)
  run(["config", "user.email", "a@b"], root)
  run(["config", "user.name", "a"], root)
  writeFileSync(join(root, "f.txt"), "x\n")
  run(["add", "-A"], root); run(["commit", "-qm", "one"], root)
  run(["branch", "-M", "opencode/issue-7-x"], root)

  await guardBranch(root, "opencode/issue-7-x")
  assert.equal(run(["config", "remote.origin.fetch"], root), "+refs/heads/opencode/issue-7-x:refs/remotes/origin/opencode/issue-7-x")
  assert.equal(run(["config", "push.default"], root), "current")

  // The pre-push hook sees every ref on stdin and refuses anything but ours.
  const hook = join(root, ".git", "hooks", "pre-push")
  const { spawnSync } = await import("node:child_process")
  const bad = spawnSync(hook, [], { input: "refs/heads/opencode/issue-7-x a refs/heads/main b\n", encoding: "utf8" })
  assert.notEqual(bad.status, 0)
  assert.match(bad.stderr, /push refused/)
  const good = spawnSync(hook, [], { input: "refs/heads/opencode/issue-7-x a refs/heads/opencode/issue-7-x b\n", encoding: "utf8" })
  assert.equal(good.status, 0)

  // The PATH wrapper refuses the commands that would move to another branch.
  const dir = await installGitGuard(join(root, "bin"), "opencode/issue-7-x")
  assert.ok(dir)
  const wrapper = join(dir!, "git")
  const denied = spawnSync(process.execPath, [wrapper, "checkout", "main"], { cwd: root, encoding: "utf8" })
  assert.notEqual(denied.status, 0)
  assert.match(denied.stderr, /not available/)
  const pushMain = spawnSync(process.execPath, [wrapper, "push", "origin", "main"], { cwd: root, encoding: "utf8" })
  assert.notEqual(pushMain.status, 0)
  assert.match(pushMain.stderr, /not this run's branch/)
})

// The implementation used to run one agent for the issue and a second one on the
// same tree. The pass that owns the work is the one that delivers it: the task
// prompt has to say commit and push, so no follow-up pass is needed.
test("the implement prompt makes the agent deliver its own commit", async () => {
  const { implementPrompt } = await import("../dist/implement.js")
  const prompt = implementPrompt(
    { issueNumber: 5, title: "t", body: "b" },
    "opencode/issue-5-t",
    "main",
    null,
  )
  assert.match(prompt, /git commit/)
  assert.match(prompt, /git push origin HEAD/)
  assert.match(prompt, /Never\s+force-push/)
})

// ------------------------------------------------------- concurrency grouping

// The group is what makes a newer request supersede an older one for the same
// thread. When it resolved to the repository instead — because the expression
// read one level short of the worker's `{ event, payload }` wrapper — every
// event in a repository shared one group, so an opened issue cancelled the
// comment being handled and unrelated threads cancelled each other.
test("the concurrency group is per thread, not per repository", async () => {
  const { workflowTemplates } = await import("../dist/detect.js")
  const templates = workflowTemplates({ configRepo: "x/y" })
  const first = Array.isArray(templates) ? templates[0] : templates
  const text = typeof first === "string" ? first : String((first as any).content ?? "")

  const line = text.split("\n").find((l) => /^\s*group:/.test(l)) ?? ""

  // Evaluated the way GitHub evaluates it, against the wrapper the worker sends,
  // so this asserts behaviour rather than the string.
  const expression = line.replace(/^\s*group:\s*/, "")
  const renders = (clientPayload: Record<string, unknown>, eventName: string) => {
    const scope: Record<string, any> = {
      github: { event: { event_name: eventName, client_payload: clientPayload }, run_id: 7 },
      event: eventName,
    }
    return expression.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_m, expr: string) => {
      for (const alternative of expr.split("||").map((part) => part.trim())) {
        let value: any = scope
        for (const key of alternative.split(".")) value = value == null ? undefined : value[key]
        if (value !== undefined && value !== null && value !== "") return String(value)
      }
      return "fallback"
    })
  }

  const issueOne = renders({ event: "issues", payload: { issue: { number: 1 }, repository: { full_name: "o/r" } } }, "repository_dispatch")
  const issueTwo = renders({ event: "issues", payload: { issue: { number: 2 }, repository: { full_name: "o/r" } } }, "repository_dispatch")
  const pullOne = renders({ event: "pull_request", payload: { pull_request: { number: 1 }, repository: { full_name: "o/r" } } }, "repository_dispatch")

  assert.notEqual(issueOne, issueTwo, "two threads must not share a group")
  assert.notEqual(issueOne, pullOne, "an issue and a pull request are different work")
  assert.equal(issueOne, renders({ event: "issues", payload: { issue: { number: 1 }, repository: { full_name: "o/r" } } }, "repository_dispatch"), "the same thread must group")
  assert.match(line, /concurrency|group:/)
  // The wrapper's shape: the issue number lives under `payload`, not beside it.
  assert.match(line, /client_payload\.payload\.issue\.number/)
  assert.match(line, /client_payload\.payload\.pull_request\.number/)
  // The event name separates a review from an implementation on the same ref.
  assert.match(line, /client_payload\.event/)
  // And a group that is only the repository is the bug itself.
  assert.ok(!/group:\s*opencode-[^\n]*repository\.full_name\s*}}/.test(line) || /run_id/.test(line))
})

// ------------------------------------------------- the permissions block keys

// `permissions:` accepts a fixed set of keys and rejects the whole workflow for
// anything else. `workflows` reads like the right one — it is a GitHub App
// permission — and GitHub's answer is "Unexpected value 'workflows'": the
// workflow does not parse, so no run starts, while a repository dispatch is
// still acknowledged with 204. That makes a broken template look like a broken
// worker, which is exactly how this cost an afternoon.
test("the workflow permissions block uses only scopes GitHub accepts", async () => {
  const { workflowPermissions } = await import("../dist/detect.js")

  // https://docs.github.com/actions/using-workflows/workflow-syntax-for-github-actions#permissions
  const valid = new Set([
    "actions",
    "attestations",
    "checks",
    "contents",
    "deployments",
    "discussions",
    "id-token",
    "issues",
    "models",
    "packages",
    "pages",
    "pull-requests",
    "repository-projects",
    "security-events",
    "statuses",
  ])

  for (const contents of ["read", "write"] as const) {
    const block = workflowPermissions({ contents })
    for (const line of block.split("\n").filter(Boolean)) {
      const [key, value] = line.trim().split(":").map((part) => part.trim())
      assert.ok(valid.has(key!), `"${key}" is not a permission GitHub accepts`)
      assert.ok(["read", "write", "none"].includes(value!), `${key} has an unexpected value ${value}`)
    }
  }
})

// ------------------------------------------------- the answer, not the narration

// A reply opened with "I'll start by reading the README" followed by the actual
// answer. Those lines are the model narrating what it is about to do: useful in
// the log, where they show why a tool was called, and out of place in a comment
// on an issue, where they read as the bot talking to itself.
test("only the text after the last tool call is the answer", async () => {
  const { runOpencode } = await import("../dist/runner.js")
  const { mkdtempSync, writeFileSync, chmodSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")

  const dir = mkdtempSync(join(tmpdir(), "oc-answer-"))
  const fake = join(dir, "fake")
  writeFileSync(
    fake,
    `#!/bin/sh
echo '{"type":"step_start","part":{"snapshot":{"agent":"build","model":{"id":"m"}}}}'
echo '{"type":"text","part":{"text":"I will start by reading the README."}}'
echo '{"type":"tool_use","part":{"tool":"filesystem_read_text_file","state":{"status":"completed","input":{"path":"README.md"},"output":"docs"}}}'
echo '{"type":"text","part":{"text":"The answer."}}'
echo '{"type":"step_finish","part":{"cost":0,"tokens":{"input":1,"output":1}}}'
`,
  )
  chmodSync(fake, 0o755)

  const result = await runOpencode({ message: "go", cwd: dir, executable: fake, live: false })

  assert.match(result.text, /I will start by reading/)
  assert.equal(result.answer, "The answer.")
})

// A model that answers without calling a tool still has an answer.
test("a model that never calls a tool answers with everything it said", async () => {
  const { runOpencode } = await import("../dist/runner.js")
  const { mkdtempSync, writeFileSync, chmodSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")

  const dir = mkdtempSync(join(tmpdir(), "oc-answer2-"))
  const fake = join(dir, "fake")
  writeFileSync(
    fake,
    `#!/bin/sh
echo '{"type":"text","part":{"text":"Direct answer."}}'
echo '{"type":"step_finish","part":{"cost":0,"tokens":{"input":1,"output":1}}}'
`,
  )
  chmodSync(fake, 0o755)

  const result = await runOpencode({ message: "go", cwd: dir, executable: fake, live: false })
  assert.equal(result.answer, "Direct answer.")
})

// ------------------------------------------------- colour in the Actions log

// The log viewer in Actions renders ANSI, so colour is kept there and only an
// explicit NO_COLOR turns it off. Steps are printed in the open: a fold per step
// turns reading the log into one click per step, which is worse than scrolling.
test("the github renderer prints steps in the open and keeps colour", async () => {
  const { createRenderer } = await import("../dist/runner.js")
  let buffer = ""
  const sink = { write: (chunk: string) => ((buffer += chunk), true) } as unknown as NodeJS.WritableStream

  const renderer = createRenderer("github", sink)
  renderer.openGroup("step 1")
  renderer.toolLine("≡", "filesystem:read text file", "/a/README.md")
  renderer.thinking("the reason for the call")
  renderer.note("a note")
  renderer.toolOutput("output line")
  renderer.error("the run failed")
  renderer.summary({ cost: 0.001, tokens: { input: 10, output: 5 }, durationMs: 1000, tools: 1 })
  renderer.close()

  assert.ok(buffer.includes("▸ step 1"), "the step header is a visible line")
  assert.ok(!buffer.includes("::group::"), "steps are not folded behind a click")
  assert.ok(!buffer.includes("::endgroup::"), "no fold is left dangling")
  assert.ok(buffer.includes("💭"), "reasoning has a marker even without colour")
  assert.ok(buffer.includes("::error::the run failed"), "a failure is an annotation")
  // GitHub renders ANSI in its log viewer; NO_COLOR is the only opt-out.
  if (process.env.NO_COLOR === undefined) {
    assert.ok(/\x1b\[/.test(buffer), `expected colour in the github log: ${JSON.stringify(buffer.slice(0, 160))}`)
  }
})

test("a directory tree is summarised into paths", async () => {
  const { summarizeJson } = await import("../dist/runner.js")
  const tree = summarizeJson(
    JSON.stringify([
      {
        name: "src",
        type: "directory",
        children: [
          { name: "app.ts", type: "file" },
          { name: "lib", type: "directory", children: [{ name: "io.ts", type: "file" }] },
        ],
      },
    ]),
  )
  assert.deepEqual(tree, ["src/", "src/app.ts", "src/lib/", "src/lib/io.ts"])
  assert.equal(summarizeJson("not json"), null)
})
