/**
 * Wires the deployed worker to the app: sets the worker's secrets from the app
 * credentials and points the app's webhook at the worker.
 *
 * Both halves matter and neither is optional:
 *   - the worker needs WEBHOOK_SECRET to verify signatures and APP_PRIVATE_KEY
 *     to mint installation tokens;
 *   - the app needs the worker's URL and the same secret, or every delivery is
 *     rejected with 401 and nothing says why.
 *
 * The secret is generated here and written to both sides, so they cannot drift.
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { randomBytes } from "node:crypto"
import { appJwt } from "../dist/app-auth.js"

const CF_TOKEN = process.env.CLOUDFLARE_API_TOKEN
const CF_ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID
const APP_ID = process.env.OPENCODE_APP_ID
const APP_KEY = process.env.OPENCODE_APP_PRIVATE_KEY
const WORKER_NAME = process.env.WORKER_NAME ?? "opencode-actions"
const WORKER_URL = process.env.WORKER_URL

if (!CF_TOKEN || !CF_ACCOUNT) throw new Error("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required")
if (!APP_ID || !APP_KEY) throw new Error("OPENCODE_APP_ID and OPENCODE_APP_PRIVATE_KEY are required")
if (!WORKER_URL) throw new Error("WORKER_URL is required, e.g. https://opencode-actions.<sub>.workers.dev")

const api = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/workers/scripts/${WORKER_NAME}`

async function cloudflare(path, init = {}) {
  const response = await fetch(`${api}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${CF_TOKEN}`, ...(init.headers ?? {}) },
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`Cloudflare ${init.method ?? "GET"} ${path} -> ${response.status}: ${text.slice(0, 300)}`)
  return text
}

async function github(path, init = {}) {
  const jwt = appJwt({ appId: APP_ID, privateKey: APP_KEY })
  const response = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${jwt}`,
      "user-agent": "opencode-actions-wire",
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`GitHub ${init.method ?? "GET"} ${path} -> ${response.status}: ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : null
}

const secret = randomBytes(32).toString("hex")

// 1. The worker's two secrets. The PEM travels as a single JSON string so the
//    newlines survive; wrangler does the same behind the scenes.
await cloudflare("/secrets", {
  method: "PUT",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ name: "WEBHOOK_SECRET", text: secret, type: "secret_text" }),
})
await cloudflare("/secrets", {
  method: "PUT",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ name: "APP_PRIVATE_KEY", text: APP_KEY, type: "secret_text" }),
})
console.log("✓ worker secrets written")

// 2. The app's webhook, with the same secret. This endpoint does exist even
//    though `PATCH /app` does not, which is what makes a full wire-up possible
//    without touching the settings page.
await github("/app/hook/config", {
  method: "PATCH",
  body: JSON.stringify({ url: WORKER_URL, content_type: "json", secret, insecure_ssl: "0" }),
})
console.log(`✓ app webhook -> ${WORKER_URL}`)

const app = await github("/app")
const events = app.events ?? []
console.log(`  app events: ${events.length ? events.join(", ") : "(none subscribed)"}`)
console.log(`  app id: ${app.id}`)

// 3. Keep the value on disk for the workflow, which needs it to redeploy
//    without invalidating the app's signatures.
const dir = join(process.env.HOME, ".config", "opencode")
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, "webhook-secret.txt"), secret + "\n", { mode: 0o600 })
console.log("✓ secret saved to ~/.config/opencode/webhook-secret.txt")

if (!events.includes("installation")) {
  console.log("\n! the app is not subscribed to `installation`, so GitHub will not deliver")
  console.log("  repository grants. Add it in the app settings, or create the app from")
  console.log("  the manifest with --webhook, which subscribes to both events.")
}
