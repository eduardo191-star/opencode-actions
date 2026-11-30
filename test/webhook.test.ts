import { test } from "node:test"
import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import worker, {
  verifySignature,
  shouldInstall,
  appJwt,
  repositoryActionWorthInstalling,
  routingDecision,
  mentionsBot,
} from "../webhook/worker.js"

const SECRET = "s3cret"

function signature(body) {
  return "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex")
}

function request(body, headers) {
  return new Request("https://example.workers.dev/", {
    method: "POST",
    body,
    headers: { "x-github-event": "installation", ...headers },
  })
}

test("verifySignature accepts a body signed with the webhook secret", async () => {
  const body = JSON.stringify({ action: "created" })
  assert.equal(await verifySignature(SECRET, body, signature(body)), true)
})

test("verifySignature rejects a body changed after signing", async () => {
  const body = JSON.stringify({ action: "created" })
  const tampered = JSON.stringify({ action: "deleted" })
  assert.equal(await verifySignature(SECRET, tampered, signature(body)), false)
})

test("verifySignature rejects a missing or malformed header", async () => {
  assert.equal(await verifySignature(SECRET, "{}", null), false)
  assert.equal(await verifySignature(SECRET, "{}", "sha256=zzzz"), false)
  assert.equal(await verifySignature("", "{}", signature("{}")), false)
})

// Without a schedule, the webhook is the only trigger, so it has to cover every
// way a repository can appear: an installation, a granted repository, and a
// created or forked repository.
test("shouldInstall covers every way a repository appears", () => {
  assert.equal(shouldInstall("installation"), true)
  assert.equal(shouldInstall("installation_repositories"), true)
  assert.equal(shouldInstall("repository"), true)
  assert.equal(shouldInstall("pull_request"), false)
  assert.equal(shouldInstall("ping"), false)
})

// This one is the loop, and it is worth its own test: a push used to reinstall
// every repository, so every commit the bot made rewrote nineteen repositories
// and started a run for each of them.
test("a push never reinstalls, or the bot's own commits reinstall the account", () => {
  assert.equal(shouldInstall("push"), false)
  assert.equal(shouldInstall("push", { ref: "refs/heads/main" }), false)
})

test("repository events only run for lifecycle changes", () => {
  assert.equal(repositoryActionWorthInstalling("created"), true)
  assert.equal(repositoryActionWorthInstalling("publicized"), true)
  assert.equal(repositoryActionWorthInstalling("edited"), true)
  // A description tweak must not spend a runner.
  assert.equal(repositoryActionWorthInstalling("archived"), false)
  assert.equal(repositoryActionWorthInstalling(undefined), false)
})

test("an unsigned request is refused before the payload is parsed", async () => {
  const response = await worker.fetch(request("not json", {}), { WEBHOOK_SECRET: SECRET })
  assert.equal(response.status, 401)
})

// The routing decision is the reason the worker exists: it happens before a
// runner is allocated, so a "no" here saves the whole job.
const repo = { default_branch: "main", full_name: "o/r" }

test("a draft pull request does not start a runner", () => {
  const decision = routingDecision("pull_request", {
    action: "opened",
    repository: repo,
    pull_request: { draft: true, base: { ref: "main" } },
  })
  assert.equal(decision.run, false)
  assert.equal(decision.reason, "draft")
})

test("a pull request to a side branch does not start a runner", () => {
  const decision = routingDecision("pull_request", {
    action: "opened",
    repository: repo,
    pull_request: { draft: false, base: { ref: "release/2" } },
  })
  assert.equal(decision.run, false)
  assert.match(String(decision.reason), /default branch/)
})

test("a ready pull request to the default branch runs", () => {
  const decision = routingDecision("pull_request", {
    action: "synchronize",
    repository: repo,
    pull_request: { draft: false, base: { ref: "main" } },
  })
  assert.equal(decision.run, true)
})

// This is the single biggest saving: without it every commit on every branch
// would start a review.
test("a push to a side branch does not start a runner", () => {
  const decision = routingDecision("push", { repository: repo, ref: "refs/heads/feature/x", commits: [] })
  assert.equal(decision.run, false)
  assert.match(String(decision.reason), /not the default branch/)
})

test("a push to the default branch runs", () => {
  assert.equal(routingDecision("push", { repository: repo, ref: "refs/heads/main", commits: [] }).run, true)
})

// Without this the bot answers its own replies forever.
test("a bot's own comment never starts a run", () => {
  const decision = routingDecision("issue_comment", {
    action: "created",
    repository: repo,
    comment: { body: "/bot review", user: { type: "Bot" } },
  })
  assert.equal(decision.run, false)
  assert.equal(decision.reason, "bot's own comment")
})

test("a comment with no mention is ignored, a mention runs", () => {
  const plain = { action: "created", repository: repo, comment: { body: "looks good to me", user: { type: "User" } } }
  assert.equal(routingDecision("issue_comment", plain).run, false)

  const mentioned = { ...plain, comment: { body: "@opencode review this", user: { type: "User" } } }
  assert.equal(routingDecision("issue_comment", mentioned).run, true)
})

// A command inside a code block is documentation, not a request.
test("a command inside a code block does not count", () => {
  assert.equal(mentionsBot("```\n/bot review\n```"), false)
  assert.equal(mentionsBot("/bot review"), true)
  assert.equal(mentionsBot("hey @opencode-bot-new explain this"), true)

  // A bare `/` is the first thing anyone types, and the CLI answers it with the
  // command list. Filtering it at the worker made the bot silent to that.
  assert.equal(mentionsBot("/"), true)
  assert.equal(mentionsBot("  /  "), true)
  // But prose that merely contains one is not a request.
  assert.equal(mentionsBot("the path is /usr/local and it fails"), false)
  assert.equal(mentionsBot("and/or"), false)
})

test("the install workflow failing does not trigger the autofix either", () => {
  const decision = routingDecision("workflow_run", {
    action: "completed",
    repository: { default_branch: "main" },
    workflow_run: { conclusion: "failure", name: "Install" },
  })
  assert.equal(decision.run, false)
})

test("the bot's own workflow failing does not trigger the bot", () => {
  const decision = routingDecision("workflow_run", {
    action: "completed",
    repository: repo,
    workflow_run: { conclusion: "failure", name: "OpenCode" },
  })
  assert.equal(decision.run, false)
})

test("a different workflow failing does trigger the autofix", () => {
  const decision = routingDecision("workflow_run", {
    action: "completed",
    repository: repo,
    workflow_run: { conclusion: "failure", name: "CI" },
  })
  assert.equal(decision.run, true)
})

test("a get request is refused", async () => {
  const response = await worker.fetch(new Request("https://example.workers.dev/"), { WEBHOOK_SECRET: SECRET })
  assert.equal(response.status, 405)
})

// The JWT has to be a real RS256 signature: GitHub rejects anything else, and a
// worker has no Node crypto to fall back on.
test("appJwt produces a JWT whose signature verifies with the public key", async () => {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey))
  const pem =
    "-----BEGIN PRIVATE KEY-----\n" +
    btoa(String.fromCharCode(...pkcs8)).replace(/(.{64})/g, "$1\n") +
    "\n-----END PRIVATE KEY-----\n"

  const now = 1_700_000_000_000
  const token = await appJwt("12345", pem, now)
  const [header, payload, signature] = token.split(".")
  const decode = (part) => JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")))

  assert.equal(decode(header).alg, "RS256")
  assert.equal(decode(payload).iss, "12345")
  assert.equal(decode(payload).iat, now / 1000 - 60)

  const verified = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    pair.publicKey,
    Uint8Array.from(atob(signature.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)),
    new TextEncoder().encode(`${header}.${payload}`),
  )
  assert.equal(verified, true)
})

// One issue produces several deliveries. `opened` arrived with `assigned` and
// `status_changed`, and each one used to start its own run and its own branch.
test("one issue, one run: the bookkeeping deliveries are ignored", () => {
  const repo = { default_branch: "main", full_name: "o/r" }
  const issue = { number: 5, title: "t", body: "b", user: { login: "u", type: "User" } }

  assert.equal(routingDecision("issues", { action: "opened", repository: repo, issue }).run, true)
  for (const action of ["status_changed", "closed", "labeled", "edited", "milestoned"]) {
    const decision = routingDecision("issues", { action, repository: repo, issue })
    assert.equal(decision.run, false, `${action} must not start a run`)
  }
})

// Opening an issue is the Copilot gesture: branch, commits, pull request.
test("an opened issue asks for an implementation", () => {
  const decision = routingDecision("issues", {
    action: "opened",
    repository: { default_branch: "main" },
    issue: { number: 5 },
  })
  assert.equal(decision.intent, "implement")
})

test("assignment only counts when it is the bot that was assigned", () => {
  const repo = { default_branch: "main" }
  const base = { action: "assigned", repository: repo, issue: { number: 5 } }
  const bot = routingDecision("issues", { ...base, assignee: { login: "opencode-actions-bot-new[bot]" } }, { appSlug: "opencode-actions-bot-new" })
  assert.equal(bot.run, true)

  const other = routingDecision("issues", { ...base, assignee: { login: "someone" } }, { appSlug: "opencode-actions-bot-new" })
  assert.equal(other.run, false)
  assert.match(String(other.reason), /someone else/)
})
