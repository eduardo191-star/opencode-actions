import { test } from "node:test"
import assert from "node:assert/strict"
import { createPrivateKey, generateKeyPairSync } from "node:crypto"

import { DEFAULT_CONFIG } from "../dist/config.js"
import { parseOverrides } from "../dist/overrides.js"
import { dispatch } from "../dist/actions.js"
import { appJwt as workerAppJwt, acknowledge, dispatch as webhookDispatch, routingDecision, shouldInstall } from "../webhook/worker.js"
import worker from "../webhook/worker.js"

test("DEFAULT_CONFIG includes continue, rebase and sync commands", () => {
  const enabled = DEFAULT_CONFIG.bot?.commands?.enabled ?? []
  for (const cmd of ["continue", "rebase", "sync", "stop", "help"]) {
    assert.ok(enabled.includes(cmd), `missing command ${cmd}`)
  }
})

test("parseOverrides accepts --reasoning off as none", () => {
  const parsed = parseOverrides("/bot review --reasoning off")
  assert.equal(parsed.reasoning, "none")
})

test("webhook accepts PKCS#1 RSA PRIVATE KEY PEMs in appJwt", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const pkcs1Pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString()
  assert.match(pkcs1Pem, /BEGIN RSA PRIVATE KEY/)

  const now = 1_700_000_000_000
  const jwt = await workerAppJwt("5976398", pkcs1Pem, now)
  const [header, payload, signature] = jwt.split(".")
  const spki = publicKey.export({ type: "spki", format: "der" })
  const cryptoKey = await crypto.subtle.importKey(
    "spki",
    spki,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  )
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    Uint8Array.from(atob(signature.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)),
    new TextEncoder().encode(`${header}.${payload}`),
  )
  assert.equal(ok, true)
})

test("shouldInstall ignores uninstall and repo removal events", () => {
  assert.equal(shouldInstall("installation", { action: "deleted" }), false)
  assert.equal(shouldInstall("installation", { action: "suspend" }), false)
  assert.equal(shouldInstall("installation", { action: "created" }), true)
  assert.equal(shouldInstall("installation_repositories", { action: "removed" }), false)
  assert.equal(shouldInstall("installation_repositories", { action: "added" }), true)
})

test("routingDecision ignores pull_request_review from a Bot", () => {
  const decision = routingDecision("pull_request_review", {
    action: "submitted",
    repository: { default_branch: "main", full_name: "o/r" },
    review: { body: "@opencode check this", user: { type: "Bot" } },
  })
  assert.equal(decision.run, false)
})

test("acknowledge targets pulls/comments for pull_request_review_comment", async () => {
  const calls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push(String(url))
    return new Response(JSON.stringify({ ok: true }), { status: 201 })
  }
  try {
    const cache = {
      idFromName: () => "id",
      get: () => ({
        fetch: async () => Response.json({ token: "cached-tok", expiresAt: Date.now() + 3600_000 }),
      }),
    }
    const res = await acknowledge(
      { TOKEN_CACHE: cache },
      "o/r",
      { comment: { id: 99 }, pull_request: { number: 5 } },
      "pull_request_review_comment",
    )
    assert.equal(res.acknowledged, true)
    assert.ok(calls.some((u) => u.endsWith("/repos/o/r/pulls/comments/99/reactions")))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("webhook dispatch drops stale cached token on 401 and retries", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const pkcs1Pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString()

  const cacheActions = []
  let cachedToken = "stale-tok"
  let dispatchAttempts = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.endsWith("/repos/o/r/installation")) {
      return Response.json({ id: 42 })
    }
    if (u.endsWith("/app/installations/42/access_tokens")) {
      return Response.json({ token: "fresh-tok", expires_at: new Date(Date.now() + 3600_000).toISOString() })
    }
    if (u.endsWith("/repos/o/r/dispatches")) {
      dispatchAttempts += 1
      if (dispatchAttempts === 1) return new Response("Bad credentials", { status: 401 })
      return new Response(null, { status: 204 })
    }
    return new Response("not found", { status: 404 })
  }

  try {
    const cache = {
      idFromName: () => "id",
      get: () => ({
        fetch: async (url) => {
          const parsed = new URL(String(url))
          cacheActions.push(parsed.pathname)
          if (parsed.pathname === "/get") return Response.json({ token: cachedToken })
          if (parsed.pathname === "/drop") {
            cachedToken = null
            return Response.json({ dropped: true })
          }
          if (parsed.pathname === "/put") {
            cachedToken = parsed.searchParams.get("token")
            return Response.json({ stored: true })
          }
          return Response.json({})
        },
      }),
    }
    const res = await webhookDispatch(
      { APP_ID: "5976398", APP_PRIVATE_KEY: pkcs1Pem, TOKEN_CACHE: cache },
      "o/r",
      "bot-event",
      { hello: 1 },
    )
    assert.equal(res.ok, true)
    assert.equal(dispatchAttempts, 2)
    assert.ok(cacheActions.includes("/drop"))
    assert.ok(cacheActions.includes("/put"))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("installation_repositories single repo passes its name to install-requested", async () => {
  const { createHmac } = await import("node:crypto")
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const pkcs1Pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString()

  let dispatchedPayload = null
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.endsWith("/repos/eduardo191-star/opencode-actions/installation")) return Response.json({ id: 1 })
    if (u.endsWith("/app/installations/1/access_tokens")) {
      return Response.json({ token: "tok", expires_at: new Date(Date.now() + 3600_000).toISOString() })
    }
    if (u.endsWith("/repos/eduardo191-star/opencode-actions/dispatches")) {
      dispatchedPayload = JSON.parse(String(init.body))
      return new Response(null, { status: 204 })
    }
    return new Response("not found", { status: 404 })
  }

  try {
    const body = JSON.stringify({
      action: "added",
      repositories_added: [{ name: "my-new-repo", full_name: "eduardo191-star/my-new-repo" }],
    })
    const sig = "sha256=" + createHmac("sha256", "sec").update(body).digest("hex")
    const req = new Request("https://hook.echosmart.me/", {
      method: "POST",
      body,
      headers: {
        "x-github-event": "installation_repositories",
        "x-github-delivery": "deliv-1",
        "x-hub-signature-256": sig,
      },
    })
    const res = await worker.fetch(req, {
      WEBHOOK_SECRET: "sec",
      APP_ID: "5976398",
      APP_PRIVATE_KEY: pkcs1Pem,
      TARGET_REPO: "eduardo191-star/opencode-actions",
    })
    assert.equal(res.status, 202)
    assert.equal(dispatchedPayload.client_payload.repository.name, "my-new-repo")
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("dispatch handles pull_request_review stop and manual review validation", async () => {
  const comments = []
  const fakeGithub = {
    comment: async (_repo, num, body) => comments.push({ num, body }),
    post: async () => ({}),
    get: async () => ({ permission: "write" }),
    getPull: async () => null,
  }
  const ctx = {
    github: fakeGithub,
    repo: { owner: "o", repo: "r" },
    config: DEFAULT_CONFIG,
    workspace: process.cwd(),
    log: () => {},
  }

  const res = await dispatch(ctx, "pull_request_review", {
    action: "submitted",
    pull_request: { number: 7 },
    review: { body: "/bot stop", user: { login: "maint", type: "User" } },
  })
  assert.equal(res.stopped, true)
  assert.equal(comments.length, 1)
  assert.match(comments[0].body, /Stopped/)

  const manualNoPr = await dispatch(ctx, "manual", {
    task: "review",
    command: "review",
  })
  assert.equal(manualNoPr.skipped, true)
})
