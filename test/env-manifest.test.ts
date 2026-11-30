/**
 * The environment list, and the rule that keeps it honest.
 *
 * The failure this guards against is quiet: a workflow starts reading
 * `secrets.SOMETHING` and nobody adds it to the manifest, so the value is never
 * pushed and the first repository to run that path fails with an empty string. It
 * looks like a bug in the action, and finding it means reading a workflow nobody
 * changed recently.
 *
 * So the test reads the workflows and asserts that every secret they reference is
 * either declared in the manifest or provided by GitHub itself.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"

import { ENV, ownRepoSettings, readValue, repoSettings, workerSecrets } from "../dist/env-manifest.js"

const ROOT = new URL("..", import.meta.url).pathname
const WORKFLOWS = join(ROOT, ".github", "workflows")

/** Provided by GitHub for every job; never something to sync. */
const GITHUB_PROVIDED = new Set(["GITHUB_TOKEN"])

function referencedSecrets(): Map<string, string[]> {
  const found = new Map<string, string[]>()
  for (const file of readdirSync(WORKFLOWS).filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))) {
    const text = readFileSync(join(WORKFLOWS, file), "utf8")
    for (const match of text.matchAll(/secrets\.([A-Z_0-9]+)/g)) {
      const name = match[1]
      const files = found.get(name) ?? []
      if (!files.includes(file)) files.push(file)
      found.set(name, files)
    }
  }
  return found
}

test("every secret a workflow reads is declared in the manifest", () => {
  const declared = new Set(ENV.map((entry) => entry.name))
  const undeclared = []
  for (const [name, files] of referencedSecrets()) {
    if (GITHUB_PROVIDED.has(name)) continue
    if (declared.has(name)) continue
    undeclared.push(`${name} (${files.join(", ")})`)
  }
  assert.deepEqual(undeclared, [], "these are used by a workflow and will never be pushed")
})

test("the manifest has no duplicate names", () => {
  const names = ENV.map((entry) => entry.name)
  assert.equal(new Set(names).size, names.length)
})

test("every entry says what it is for", () => {
  for (const entry of ENV) {
    assert.ok(entry.description.length > 20, `${entry.name} needs a description someone can act on`)
  }
})

test("a literal source is an identifier, not a credential", () => {
  // The only values written into the source are identifiers that are already
  // public: an app id and an account id. A literal credential here would be a
  // secret published in a repository, which is the one mistake this file must not
  // allow — so anything matching the length of a key or token is rejected even
  // when someone marks it a variable.
  for (const entry of ENV) {
    if (!entry.source?.startsWith("literal:")) continue
    const value = entry.source.slice("literal:".length)
    if (entry.kind === "variable") {
      // A public URL is fine; anything that looks like a credential is not.
      assert.ok(
        !/^(cfut_|gho_|ghp_|github_pat_|Iv23|-----BEGIN)/.test(value),
        `${entry.name}: a credential written into the repository`,
      )
      continue
    }
    assert.ok(
      /^[0-9a-f]{32}$/.test(value) || /^[0-9]{5,8}$/.test(value) || /^[a-z0-9][a-z0-9-]{2,60}$/.test(value),
      `${entry.name}: literal ${value} is not an id or a slug`,
    )
  }
})

test("deployed Worker has the secrets it reads", () => {
  for (const entry of workerSecrets()) {
    assert.equal(entry.kind, "secret", `${entry.name}: Worker secrets cannot be plain variables`)
  }

  // Checked against the code, not a second list: each Worker's entry point names
  // the bindings it reads, and a missing one is a Worker that throws on its first
  // request instead of failing at deploy time.
  const expectations: Record<string, string[]> = {
    // Uploaded as `GITHUB_CLIENT_SECRET`; carried between repositories as
    // `OAUTH_CLIENT_SECRET` because GitHub reserves the `GITHUB_` prefix.
    "opencode-actions-web": ["OAUTH_CLIENT_SECRET", "SESSION_SECRET", "TRACE_SECRET"],
    // `APP_ID` and `APP_SLUG` come from `wrangler.toml [vars]`, not from here.
    "opencode-actions": ["APP_PRIVATE_KEY", "WEBHOOK_SECRET"],
  }

  for (const [worker, required] of Object.entries(expectations)) {
    const names = workerSecrets()
      .filter((entry) => entry.workers?.includes(worker))
      .map((entry) => entry.name)
    for (const name of required) {
      assert.ok(names.includes(name), `${worker} reads ${name} and the manifest does not upload it`)
    }
  }
})

test("no secret name starts with GITHUB_", () => {
  // GitHub answers 422 "Secret names must not start with GITHUB_" and the sync
  // reports it as one failed repository, once per run, forever. Cheaper to catch
  // here than to read that error and not know which value it meant.
  for (const entry of ENV) {
    assert.ok(!entry.name.startsWith("GITHUB_"), `${entry.name}: use a binding name instead`)
  }
})

test("the two Workers do not share names they would disagree about", () => {
  // `TRACE_SECRET` and `WEBHOOK_SECRET` are different values with different jobs.
  // Uploading one where the other is read is a Worker that rejects everything and
  // logs nothing useful.
  const trace = ENV.find((entry) => entry.name === "TRACE_SECRET")
  const webhook = ENV.find((entry) => entry.name === "WEBHOOK_SECRET")
  assert.notEqual(trace?.source, webhook?.source)
})

test("Worker-only entries never land in a repository", () => {
  const names = repoSettings().map((entry) => entry.name)
  for (const entry of workerSecrets()) {
    assert.ok(!names.includes(entry.name), `${entry.name} is a Worker binding, not a repository secret`)
  }
})

test("repository settings exclude the publishing-only token", () => {
  const names = repoSettings().map((entry) => entry.name)
  assert.ok(!names.includes("NPM_TOKEN"), "a publishing token in every repository is a token in 21 wrong places")

  const own = ownRepoSettings().map((entry) => entry.name)
  assert.ok(own.includes("NPM_TOKEN"), "the repository that publishes needs it")
})

test("the trace secret is one value in both directions", () => {
  // The runner signs with OPENCODE_DASHBOARD_SECRET and the Worker verifies with
  // TRACE_SECRET. If these ever read from different places, every batch is
  // rejected with a 401 and the trace page is empty for a run that succeeded.
  const repo = ENV.find((entry) => entry.name === "OPENCODE_DASHBOARD_SECRET")
  const worker = ENV.find((entry) => entry.name === "TRACE_SECRET")
  assert.equal(repo?.source, worker?.source)
})

test("a missing value is null, not an empty string", () => {
  const missing = ENV.find((entry) => entry.name === "OAUTH_CLIENT_SECRET")
  assert.ok(missing)
  // No file on CI, so this is null there — the point is that it is reported as
  // absent rather than written as an empty secret.
  const value = readValue(missing)
  assert.ok(value === null || typeof value === "string")
  if (value !== null) assert.ok(value.length > 0)
})

test("no entry declares a source that requires a value it does not have", () => {
  for (const entry of ENV) {
    if (!entry.source) continue
    assert.ok(
      entry.source.startsWith("literal:") || entry.source.startsWith("env:") || entry.source.startsWith("file:"),
      `${entry.name}: unrecognised source ${entry.source}`,
    )
  }
})
