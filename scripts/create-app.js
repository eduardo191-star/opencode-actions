#!/usr/bin/env node
/**
 * Creates the GitHub App from `github-app-manifest.json` and stores its
 * credentials as repository secrets.
 *
 * Why this cannot be a pure API call: GitHub only creates an app through the
 * *manifest flow*, which is a browser round trip. The manifest is POSTed to
 * `https://github.com/settings/apps/new`, GitHub asks the signed-in owner to
 * click "Create GitHub App", and it redirects back with a one-time code. That
 * code is the only thing that can be exchanged for the app id and private key.
 *
 * So the shape is: start a loopback listener, open one form, let the owner
 * confirm, convert the code, then store the credentials. Everything after the
 * click is automatic.
 *
 *   node scripts/create-app.js [--owner eduardo191-star] [--name opencode-actions]
 *
 * Requires `gh` authenticated as the owner (used to write the two secrets).
 */

import { createServer } from "node:http"
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { createRequire } from "node:module"

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, "..")

function parseArgs(argv) {
  const args = { owner: "eduardo191-star", name: "opencode-actions-bot", repo: "", port: 8989, apply: true, webhook: "" }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (flag === "--owner") args.owner = argv[++i]
    else if (flag === "--name") args.name = argv[++i]
    else if (flag === "--repo") args.repo = argv[++i]
    else if (flag === "--port") args.port = Number(argv[++i])
    else if (flag === "--webhook") args.webhook = argv[++i]
    else if (flag === "--print-only") args.apply = false
  }
  return args
}

const args = parseArgs(process.argv.slice(2))
const target = args.repo || `${args.owner}/opencode-actions`
const state = randomBytes(16).toString("hex")

const manifest = JSON.parse(readFileSync(join(root, "github-app-manifest.json"), "utf8"))
manifest.name = args.name
manifest.url = `https://github.com/${target}`

// `hook_attributes` and `default_events` cannot be changed through the API after
// an app exists, so they must be right at creation. The manifest already
// declares the production webhook; `--webhook` overrides it for a different
// deployment, and the absence of both leaves the hook inactive on purpose.
//
// The events themselves come from the manifest and are what the app is allowed
// to hear. `installation` and `installation_repositories` are lifecycle events:
// GitHub delivers them to every app and rejects them inside `default_events`
// ("Default events unsupported"), so they are absent there by rule, not by
// choice. Clearing this list — as this script used to — left the app with no
// subscriptions at all, which is why it only ever saw installations.
const LIFECYCLE_EVENTS = ["installation", "installation_repositories"]
manifest.default_events = (manifest.default_events ?? []).filter((event) => !LIFECYCLE_EVENTS.includes(event))
if (!manifest.default_events.length) {
  throw new Error("github-app-manifest.json declares no events; the app would only receive installations")
}

if (args.webhook) {
  manifest.hook_attributes = { url: args.webhook, active: true }
} else if (!manifest.hook_attributes?.active) {
  // No hook, so no event is delivered anywhere; the list stays for the day one
  // is added, and an inactive hook simply sends nothing.
  manifest.hook_attributes = { url: `https://github.com/${target}`, active: false }
}
manifest.redirect_url = `http://127.0.0.1:${args.port}/callback`
manifest.setup_url = `https://github.com/${target}#installed`

const form = `<html><body>
<form id="f" action="https://github.com/settings/apps/new?state=${state}" method="post">
<textarea id="m">${JSON.stringify(manifest).replace(/</g, "\\u003c")}</textarea>
<input type="hidden" name="manifest" id="manifest">
</form>
<script>document.getElementById("manifest").value = document.getElementById("m").value; document.getElementById("f").submit();</script>
</body></html>`

/**
 * crypto_box_seal, which is what a repository secret requires. `sodium-native`
 * is an optional install; without it the caller is told to set the secret by
 * hand rather than guessing at an encryption nobody verified.
 */
async function seal(value, publicKeyBase64) {
  const sodium = (() => {
    try {
      return createRequire(import.meta.url)("sodium-native")
    } catch {
      return null
    }
  })()
  if (!sodium) throw new Error("sealing a secret needs `sodium-native`: npm i -g sodium-native")
  const key = Buffer.from(publicKeyBase64, "base64")
  const message = Buffer.from(value, "utf8")
  const sealed = Buffer.alloc(message.length + sodium.crypto_box_SEALBYTES)
  sodium.crypto_box_seal(sealed, message, key)
  return sealed.toString("base64")
}

/** POST /app-manifests/{code}/conversions; no auth needed, the code is the grant. */
async function convert(code) {
  const response = await fetch(`https://api.github.com/app-manifests/${code}/conversions`, {
    method: "POST",
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "opencode-actions-bootstrap",
    },
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`conversion failed (${response.status}): ${text.slice(0, 400)}`)
  return JSON.parse(text)
}

async function main() {
  console.error(`→ creating GitHub App "${manifest.name}" owned by ${args.owner}`)
  console.error(`  webhook: ${manifest.hook_attributes.active ? manifest.hook_attributes.url : "(inactive)"}`)
  console.error(`  permissions: ${Object.entries(manifest.default_permissions).map(([k, v]) => `${k}:${v}`).join(", ")}`)

  const app = await new Promise((resolveApp, rejectApp) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${args.port}`)
      if (url.pathname === "/start") {
        res.writeHead(200, { "content-type": "text/html" })
        res.end(form)
        return
      }
      if (url.pathname === "/callback") {
        if (url.searchParams.get("state") !== state) {
          res.writeHead(400).end("state mismatch")
          return
        }
        const code = url.searchParams.get("code")
        if (!code) {
          res.writeHead(400).end("no code")
          return
        }
        res.writeHead(200, { "content-type": "text/html" })
        res.end("<h2>App created.</h2><p>Close this tab and return to the terminal.</p>")
        server.close()
        convert(code).then(resolveApp, rejectApp)
        return
      }
      res.writeHead(404).end("not found")
    })
    server.listen(args.port, "127.0.0.1", () => {
      console.error(`\n  Open this URL and click "Create GitHub App":\n\n    http://127.0.0.1:${args.port}/start\n`)
      console.error("  (a public URL is not needed; the loopback address is enough)")
    })
    const timer = setTimeout(() => {
      server.close()
      rejectApp(new Error("timed out after 10 minutes waiting for the app to be created"))
    }, 10 * 60 * 1000)
    timer.unref()
  })

  console.error(`✓ app ${app.id} (${app.slug}) created`)

  const keyDir = join(process.env.HOME ?? tmpdir(), ".config", "opencode")
  mkdirSync(keyDir, { recursive: true })
  const keyFile = join(keyDir, `app-${app.slug}.pem`)
  writeFileSync(keyFile, app.pem, { mode: 0o600 })
  const credentialsPath = join(root, ".app-credentials.json")
  writeFileSync(
    credentialsPath,
    JSON.stringify({ appId: String(app.id), slug: app.slug, clientId: app.client_id }, null, 2) + "\n",
    { mode: 0o600 },
  )

  if (args.apply) {
    // `gh` prints the value it read when the file confuses its parser, which
    // would put the private key in the terminal and in any captured log. The
    // API takes the base64 payload directly, so nothing is echoed.
    const token = execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim()
    const api = async (name, value) => {
      const res = await fetch(`https://api.github.com/repos/${target}/actions/secrets/public-key`, {
        headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": "opencode-actions-bootstrap" },
      })
      const { key, key_id } = await res.json()
      const sealed = await seal(value, key)
      const put = await fetch(`https://api.github.com/repos/${target}/actions/secrets/${name}`, {
        method: "PUT",
        headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": "opencode-actions-bootstrap", "content-type": "application/json" },
        body: JSON.stringify({ encrypted_value: sealed, key_id }),
      })
      if (!put.ok) throw new Error(`${name}: ${put.status} ${(await put.text()).slice(0, 200)}`)
    }
    await api("OPENCODE_APP_ID", String(app.id))
    await api("OPENCODE_APP_PRIVATE_KEY", app.pem.trim())

    // GitHub generates the secret when the manifest sets the webhook active.
    // It is stored once in the worker and once for the Webhook workflow, so a
    // redeploy never invalidates the app's signed requests.
    if (app.webhook_secret) {
      await api("OPENCODE_WEBHOOK_SECRET", app.webhook_secret)
      console.error("✓ secret OPENCODE_WEBHOOK_SECRET written")
    }
    console.error(`✓ secrets OPENCODE_APP_ID and OPENCODE_APP_PRIVATE_KEY written to ${target}`)
  }

  console.error(`\n→ install the app on the repositories it should cover:\n\n    https://github.com/apps/${app.slug}/installations/new\n`)
  console.error("  Choose the account and either all repositories (new ones are then covered")
  console.error("  automatically) or a selection. The bot can only ever reach what you pick.")
  process.stdout.write(JSON.stringify({ appId: String(app.id), slug: app.slug, installUrl: `https://github.com/apps/${app.slug}/installations/new` }) + "\n")
}

main().catch((error) => {
  console.error(`✗ ${error.message}`)
  process.exitCode = 1
})
