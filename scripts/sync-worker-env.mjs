#!/usr/bin/env node
/**
 * Push the manifest to the dashboard's Worker as encrypted secrets.
 *
 * Separate from `sync-env.mjs` because it is a different API and a different
 * lifecycle. Repository secrets are per repository and compared before writing;
 * a Worker's secrets are write-only — the API never returns a value — so every
 * one is uploaded on every sync. That is the only way to guarantee the Worker has
 * the same value the repositories do, which is the entire point: the runner signs
 * with `OPENCODE_DASHBOARD_SECRET` and the Worker verifies with `TRACE_SECRET`, and
 * a pair that drifted is every trace rejected with a 401.
 *
 *   node scripts/sync-worker-env.mjs --dry-run
 *   node scripts/sync-worker-env.mjs
 *
 * Wrangler cannot do this on this machine (its `workerd` binary has no arm64
 * Android build), so this talks to the API directly. The payload is multipart
 * because that is what the secrets endpoint expects for a text value.
 */

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const MANIFEST = new URL("../dist/env-manifest.js", import.meta.url)
if (!existsSync(MANIFEST)) {
  console.error("build first: npm run build (needs dist/env-manifest.js)")
  process.exit(1)
}
const { workerSecrets, workerNames, readValue } = await import(MANIFEST)

const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID ?? "dd34861303db0dac0f4384724282afbe"
// The file is the same one the manifest reads for the repository secret, so a
// laptop and CI are configured the same way and neither needs an export.
const TOKEN =
  process.env.CLOUDFLARE_API_TOKEN ??
  (existsSync(join(homedir(), ".config", "opencode", "cloudflare-token.txt"))
    ? readFileSync(join(homedir(), ".config", "opencode", "cloudflare-token.txt"), "utf8").trim()
    : undefined)
/** `--worker name` limits the run to one; the default is every Worker the manifest names. */
const requested = process.argv.includes("--worker") ? [process.argv[process.argv.indexOf("--worker") + 1]] : null
const dryRun = process.argv.includes("--dry-run")

if (!TOKEN) {
  console.error("CLOUDFLARE_API_TOKEN is required (scopes: Workers Scripts:Edit)")
  process.exit(1)
}

const entries = workerSecrets().filter((entry) => !requested || entry.workers?.some((name) => requested.includes(name)))
const workers = requested ?? workerNames()

// A value read once and used for every Worker it belongs to: the webhook Worker
// and the dashboard share the PEM, and reading a file twice is a chance for the
// two copies to differ.
const values = new Map()
for (const entry of entries) {
  const value = readValue(entry)
  if (value !== null) values.set(entry.name, value)
  else console.log(`· no value for ${entry.name} (${entry.description})`)
}

console.log(`\nworkers: ${workers.join(", ")}`)
console.log(`secrets: ${values.size} of ${entries.length} have a value`)

/**
 * Upload one secret.
 *
 * The endpoint only exists once the Worker has been deployed; before that it
 * answers "This Worker does not exist", which is a real ordering constraint and
 * not an error to retry: the deploy creates the script, the secrets follow.
 */
async function put(script, name, text) {
  // JSON, not multipart. The endpoint takes a JSON body for a text secret; a
  // multipart one is answered with "Could not parse request body", which reads
  // like a malformed secret rather than the wrong content type.
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/${script}/secrets`, {
    method: "PUT",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ name, text, type: "secret_text" }),
  })

  const data = await response.json().catch(() => null)
  if (!response.ok || !data?.success) {
    const message = data?.errors?.[0]?.message ?? `HTTP ${response.status}`
    return { ok: false, message }
  }
  return { ok: true }
}

let failed = 0
for (const worker of workers) {
  const names = [...values.entries()].filter(([name]) => entries.find((entry) => entry.name === name)?.workers?.includes(worker))
  if (!names.length) continue
  console.log(`\n${worker}`)

  for (const [name, value] of names) {
    if (dryRun) {
      const binding = entries.find((entry) => entry.name === name)?.binding ?? name
      console.log(`  would upload ${binding}`)
      continue
    }
    const binding = entries.find((entry) => entry.name === name)?.binding ?? name
    const result = await put(worker, binding, value)
    if (result.ok) {
      console.log(`  ✓ ${binding}${binding === name ? "" : ` (from ${name})`}`)
    } else if (result.message?.includes("does not exist")) {
      // The endpoint only exists after the script does: the deploy creates the
      // Worker, the secrets follow it. Not an error to retry with a backoff.
      console.log(`  · ${name}: deploy ${worker} first, then re-run`)
      failed += 1
    } else {
      console.log(`  ✗ ${name}: ${result.message}`)
      failed += 1
    }
  }
}

process.exit(failed > 0 ? 1 : 0)
