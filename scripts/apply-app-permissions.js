#!/usr/bin/env node
/**
 * Applies the permissions in `github-app-manifest.json` to an app that already
 * exists.
 *
 * GitHub has no API for this. `PATCH /app` answers 404, and the settings page
 * only accepts a browser session, so the change is a form submission with the
 * permissions encoded as `default_permissions[...]` plus a CSRF token.
 *
 * The script therefore serves one page on loopback that posts the form with the
 * session cookie the browser already has. Nothing is echoed: the PEM is never
 * read here, and only a status is printed.
 *
 *   node scripts/apply-app-permissions.js --slug opencode-actions
 */

import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { join, resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const manifest = JSON.parse(readFileSync(join(root, "github-app-manifest.json"), "utf8"))

function parseArgs(argv) {
  const args = { slug: "opencode-actions", port: 8990 }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--slug") args.slug = argv[++i]
    else if (argv[i] === "--port") args.port = Number(argv[++i])
  }
  return args
}

const args = parseArgs(process.argv.slice(2))
const action = `/settings/apps/${args.slug}`

const fields = Object.entries(manifest.default_permissions)
  .map(([key, level]) => `<input type="hidden" name="default_permissions[${key}]" value="${level}">`)
  .join("\n")

// `public: false` and an inactive webhook are kept as they are: the manifest is
// the source of truth for what the bot needs, and the script only pushes it.
const page = `<!doctype html>
<html><body>
<h3>Applying permissions to ${args.slug}</h3>
<form id="f" method="post" action="${action}">
  <input type="hidden" name="_method" value="put">
  ${fields}
  <input type="hidden" name="public" value="${manifest.public ? "true" : "false"}">
  <input type="hidden" name="hook_active" value="false">
  <button type="submit">Apply</button>
</form>
<noscript>JavaScript is needed to submit this automatically.</noscript>
<script>
  // GitHub rejects a POST without its authenticity token, which is only in the
  // page it serves to a signed-in session, so the form is fetched first and
  // the token copied in before submitting.
  (async () => {
    try {
      const html = await (await fetch("${action}", { credentials: "include" })).text()
      const token = html.match(/name="authenticity_token" value="([^"]+)"/)?.[1]
      if (!token) {
        document.body.insertAdjacentHTML("beforeend", "<p><b>Not signed in.</b> Sign in to GitHub in this browser, then reload this page.</p>")
        return
      }
      const input = document.createElement("input")
      input.type = "hidden"
      input.name = "authenticity_token"
      input.value = token
      document.getElementById("f").appendChild(input)
      document.getElementById("f").submit()
    } catch (error) {
      document.body.insertAdjacentHTML("beforeend", "<p>Could not load the settings page: " + error.message + "</p>")
    }
  })()
</script>
</body></html>`

createServer((req, res) => {
  if (req.url === "/") {
    res.writeHead(200, { "content-type": "text/html" })
    res.end(page)
    return
  }
  res.writeHead(404).end("not found")
}).listen(args.port, "127.0.0.1", () => {
  console.error(`→ open http://127.0.0.1:${args.port}/ and sign in to GitHub if asked`)
  console.error(`  this applies ${Object.keys(manifest.default_permissions).length} permissions to ${args.slug}`)
})
