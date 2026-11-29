import { test } from "node:test"
import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import worker, { verifySignature, shouldInstall, appJwt } from "../webhook/worker.js"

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

// The webhook exists for exactly two events: an installation appearing and a
// repository being granted to it. Everything else must stay silent, or every
// push would trigger an install run.
test("shouldInstall only fires for repository-set changes", () => {
  assert.equal(shouldInstall("installation"), true)
  assert.equal(shouldInstall("installation_repositories"), true)
  assert.equal(shouldInstall("push"), false)
  assert.equal(shouldInstall("pull_request"), false)
  assert.equal(shouldInstall("ping"), false)
})

test("an unsigned request is refused before the payload is parsed", async () => {
  const response = await worker.fetch(request("not json", {}), { WEBHOOK_SECRET: SECRET })
  assert.equal(response.status, 401)
})

test("an unrelated event is acknowledged without doing anything", async () => {
  const body = JSON.stringify({ action: "opened" })
  const response = await worker.fetch(request(body, { "x-hub-signature-256": signature(body), "x-github-event": "pull_request" }), {
    WEBHOOK_SECRET: SECRET,
  })
  assert.equal(response.status, 204)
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
