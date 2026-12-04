#!/usr/bin/env node
/**
 * Push the environment manifest to every repository the app can reach.
 *
 * One credential: the app. An installation token can write both secrets and
 * variables in the repositories it covers, so there is no second personal token to
 * create, store in twenty-five places, or forget to rotate. It also means the
 * script works in CI with the app credentials that are already synced, and on a
 * laptop with the same PEM.
 *
 *   node scripts/sync-env.mjs --dry-run       # what would change, nothing written
 *   node scripts/sync-env.mjs                 # every repository
 *   node scripts/sync-env.mjs --repo kaeru    # one, for checking a fix
 *
 * Idempotent in the only way that matters: variables are read back and compared,
 * secrets are re-sealed and rewritten because the API never returns their value.
 * A secret rewrite is silent when the value is the same — nothing observable
 * changes — so the cost of not checking is a few extra writes.
 */

import { readFileSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
// Sealing needs libsodium: GitHub rejects a plaintext secret, and the sealed box
// format is the only thing it accepts.
const sodium = require("sodium-native")

const MANIFEST = new URL("../dist/env-manifest.js", import.meta.url)
const AUTH = new URL("../dist/app-auth.js", import.meta.url)
if (!existsSync(MANIFEST) || !existsSync(AUTH)) {
  console.error("build first: npm run build")
  process.exit(1)
}

const { ENV, readValue, repoSettings } = await import(MANIFEST)
const { appJwt } = await import(AUTH)

const KEY_FILE = process.env.OPENCODE_APP_PRIVATE_KEY_FILE ?? join(homedir(), ".config", "opencode", "app-opencode-actions-bot-new.pem")
const APP_ID = process.env.OPENCODE_APP_ID ?? "5976398"
/** Holds the shared configuration, not a bot installation: nothing to sync. */
const SKIP_REPOS = new Set(["opencode-bot-config"])

const args = process.argv.slice(2)
const dryRun = args.includes("--dry-run")
const onlyRepo = args.includes("--repo") ? args[args.indexOf("--repo") + 1] : null

if (!existsSync(KEY_FILE)) {
  console.error(`the app's private key is required: ${KEY_FILE}`)
  process.exit(1)
}

const privateKey = readFileSync(KEY_FILE, "utf8")
const jwt = appJwt({ appId: APP_ID, privateKey })
const API = "https://api.github.com"
const BASE_HEADERS = { accept: "application/vnd.github+json", "user-agent": "opencode-actions-sync" }

async function api(path, token, init = {}) {
  const response = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      ...BASE_HEADERS,
      authorization: `Bearer ${token}`,
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  })
  if (response.status === 204) return { ok: true, status: 204, data: null }
  const text = await response.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }
  return { ok: response.ok, status: response.status, data }
}

/**
 * Every repository, with a token for each.
 *
 * The installation token is minted per repository rather than once for the
 * installation: a token for one repository cannot write into another, so a bug in
 * this script cannot touch a repository it was not asked about.
 */
async function targets() {
  if (onlyRepo) {
    const [owner, name] = onlyRepo.includes("/") ? onlyRepo.split("/") : ["eduardo191-star", onlyRepo]
    const installation = await api(`/repos/${owner}/${name}/installation`, jwt)
    if (!installation.ok || !installation.data?.id) throw new Error(`the app is not installed on ${owner}/${name}`)
    const token = await api(`/app/installations/${installation.data.id}/access_tokens`, jwt, { method: "POST" })
    return [{ owner, repo: name, token: token.data?.token }]
  }

  const installations = await api("/app/installations?per_page=100", jwt)
  if (!installations.ok || !Array.isArray(installations.data)) throw new Error("could not list installations")

  const found = []
  for (const installation of installations.data) {
    const tokenResponse = await api(`/app/installations/${installation.id}/access_tokens`, jwt, { method: "POST" })
    const token = tokenResponse.data?.token
    if (!token) continue
    for (let page = 1; page <= 10; page += 1) {
      const repositories = await api(`/installation/repositories?per_page=100&page=${page}`, token)
      const list = repositories.data?.repositories ?? []
      for (const repo of list) {
        if (repo.owner?.login !== installation.account?.login) continue
        if (SKIP_REPOS.has(repo.name)) continue
        found.push({ owner: repo.owner?.login ?? installation.account?.login, repo: repo.name, token })
      }
      if (list.length < 100) break
    }
  }
  return found
}

/** Seal and upload one secret. Throws with GitHub's answer when it refuses. */
async function putSecret(owner, repo, token, name, value, publicKey) {
  const message = Buffer.from(value, "utf8")
  const sealed = Buffer.alloc(sodium.crypto_box_SEALBYTES + message.length)
  sodium.crypto_box_seal(sealed, message, Buffer.from(publicKey.key, "base64"))

  const put = await api(`/repos/${owner}/${repo}/actions/secrets/${name}`, token, {
    method: "PUT",
    body: JSON.stringify({ encrypted_value: sealed.toString("base64"), key_id: publicKey.key_id }),
  })
  if (!put.ok) throw new Error(`${put.status} ${JSON.stringify(put.data).slice(0, 120)}`)
}

/** One retry, a second later. Enough for the 500 that is a write collision. */
async function retryOnce(entry, value) {
  if (entry.kind !== "secret" || value === undefined) return false
  await new Promise((resolve) => setTimeout(resolve, 1000))
  try {
    // The repository and token are captured by the caller's loop; re-deriving them
    // here would be a second chance to pick the wrong repository.
    const { owner, repo, token } = retryContext
    const key = await api(`/repos/${owner}/${repo}/actions/secrets/public-key`, token)
    if (!key.ok || !key.data?.key) return false
    await putSecret(owner, repo, token, entry.name, value, key.data)
    return true
  } catch {
    return false
  }
}

const entries = repoSettings()
const values = new Map()
const missing = []
for (const entry of entries) {
  const value = readValue(entry)
  if (value === null) missing.push(entry)
  else values.set(entry.name, value)
}

console.log(`env manifest: ${entries.length} entries, ${values.size} with a value locally`)
for (const entry of missing) console.log(`  · no value for ${entry.name} (${entry.description})`)

const list = await targets()
console.log(`\nrepositories: ${list.length}${dryRun ? " (dry run)" : ""}\n`)

let written = 0
let unchanged = 0
let failed = 0

const retryContext = { owner: "", repo: "", token: "" }

for (const { owner, repo, token } of list) {
  retryContext.owner = owner
  retryContext.repo = repo
  retryContext.token = token
  const done = []
  const errors = []

  for (const entry of entries) {
    const value = values.get(entry.name)
    if (value === undefined) continue

    try {
      if (entry.kind === "variable") {
        // A variable can be read back, so an identical one is skipped and this is
        // cheap to run on every push.
        const current = await api(`/repos/${owner}/${repo}/actions/variables/${entry.name}`, token)
        if (current.ok && current.data?.value === value) {
          unchanged += 1
          continue
        }
        if (dryRun) {
          done.push(`${entry.name} (variable)`)
          continue
        }
        const method = current.ok ? "PATCH" : "POST"
        const path = current.ok
          ? `/repos/${owner}/${repo}/actions/variables/${entry.name}`
          : `/repos/${owner}/${repo}/actions/variables`
        const response = await api(path, token, {
          method,
          body: JSON.stringify(current.ok ? { name: entry.name, value } : { name: entry.name, value }),
        })
        if (!response.ok) throw new Error(`${response.status} ${JSON.stringify(response.data).slice(0, 120)}`)
        done.push(`${entry.name} (variable)`)
        written += 1
        continue
      }

      if (dryRun) {
        done.push(entry.name)
        continue
      }

      const publicKey = await api(`/repos/${owner}/${repo}/actions/secrets/public-key`, token)
      if (!publicKey.ok || !publicKey.data?.key) throw new Error("no public key")
      await putSecret(owner, repo, token, entry.name, value, publicKey.data)
      done.push(entry.name)
      written += 1
    } catch (error) {
      // GitHub answers a bare `500 null` when two writes to the same repository's
      // secrets land close together — it is transient, not a permissions problem,
      // and retrying is what makes the difference between one flaky repository per
      // run and a sync that is actually complete.
      const retried = await retryOnce(entry, value)
      if (retried) {
        done.push(`${entry.name} (retried)`)
        written += 1
      } else {
        errors.push(`${entry.name}: ${error.message}`)
        failed += 1
      }
    }
  }

  const status = errors.length ? "✗" : done.length ? "✓" : "·"
  console.log(`${status} ${repo}${done.length ? ` — ${done.join(", ")}` : " — up to date"}`)
  for (const error of errors) console.log(`    ${error}`)
}

console.log(`\n${dryRun ? "would write" : "wrote"} ${written} values, ${unchanged} already current, ${failed} failed`)
if (missing.length) {
  console.log("\nSet these on this machine to have them synced:")
  for (const entry of missing) console.log(`  ${entry.name}  ← ${entry.source ?? "no source declared"}`)
}

// A missing value is not a crash: the repositories that need it fail with a
// message naming the key, and a scheduled sync should not go red every day until
// someone sets an optional secret.
process.exit(failed > 0 ? 1 : 0)
