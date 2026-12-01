#!/usr/bin/env node
/**
 * Derives the GitHub Marketplace listing slug for this action.
 *
 * The listing URL is https://github.com/marketplace/actions/<slug>, and the
 * slug comes from `name` in action.yml — not from the repository or package
 * name. docker/login-action, for example, is listed as "docker-login" after
 * its `name: "Docker Login"`, while its repository name would give
 * "login-action", which is a 404.
 *
 * The Marketplace workflow used to guess the slug from the npm package name.
 * That only worked while the package name happened to slugify to the same
 * string as the action name, and a divergence would make the listing check
 * report "not listed" forever, re-opening the tracking issue after publish.
 *
 * The transformation mirrors what GitHub does with observed listings:
 * lowercase, whitespace runs become single hyphens, anything else that is not
 * [a-z0-9-] is dropped, and leading/trailing/repeated hyphens collapse.
 */
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

export function marketplaceSlug(name) {
  return String(name)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
}

// action.yml stores the name flat at the top of the file, quoted; the same
// indentation-aware read as check-marketplace.js, without its full rule set.
function actionName(file = "action.yml") {
  for (const line of readFileSync(file, "utf8").replace(/\r\n/g, "\n").split("\n")) {
    const match = /^name:\s*(.*)$/.exec(line)
    if (match) {
      const value = match[1].trim()
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        return value.slice(1, -1)
      }
      return value
    }
  }
  throw new Error(`${file} has no top-level \`name\``)
}

// Only act as a CLI when run directly, so the tests can import the function.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const slug = marketplaceSlug(actionName())
    if (!slug) throw new Error("the action name slugifies to an empty string")
    console.log(slug)
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
