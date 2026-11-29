#!/usr/bin/env node
/**
 * Prints the repositories an app installation can reach, one per line.
 *
 * `GET /installation/repositories` refuses a personal token and only accepts an
 * installation token, so this mints one from the app JWT. That is also the
 * honest test of the app: the list it prints is exactly what the bot can touch.
 *
 *   node scripts/app-repos.cjs <pem> <app-id>
 */
const fs = require("node:fs")
const { appJwt } = require("../dist/app-auth.js")

const [pemPath, appId] = process.argv.slice(2)
if (!pemPath || !appId) {
  console.error("usage: app-repos.cjs <pem> <app-id>")
  process.exit(2)
}

const jwt = appJwt({ appId, privateKey: fs.readFileSync(pemPath, "utf8") })
const H = { accept: "application/vnd.github+json", authorization: `Bearer ${jwt}` }

async function main() {
  const installations = await (await fetch("https://api.github.com/app/installations", { headers: H })).json()
  if (!Array.isArray(installations) || !installations.length) {
    console.error("the app has no installations")
    process.exit(1)
  }
  const repos = new Set()
  for (const installation of installations) {
    const token = (await (await fetch(`https://api.github.com/app/installations/${installation.id}/access_tokens`, { method: "POST", headers: H })).json()).token
    if (!token) continue
    const data = await (await fetch("https://api.github.com/installation/repositories?per_page=100", {
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}` },
    })).json()
    for (const repo of data.repositories ?? []) if (repo.owner?.login === installation.account?.login) repos.add(repo.name)
  }
  process.stdout.write([...repos].sort().join("\n") + "\n")
  console.error(`${repos.size} repositories across ${installations.length} installation(s)`)
}

main().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
