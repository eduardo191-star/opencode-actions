import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { marketplaceSlug } from "../scripts/marketplace-slug.js"

// The Marketplace listing URL is /marketplace/actions/<slug> and the slug is
// GitHub's transformation of `name` in action.yml — docker/login-action is
// listed as "docker-login" from `name: "Docker Login"`, not "login-action"
// from its repository name. The listing check in the Marketplace workflow used
// to guess the slug from the npm package name, which only agreed with the
// action name by coincidence; a divergence would have made the check report
// "not listed" forever and kept the tracking issue open after publishing.
test("slugifies an action name the way GitHub does", () => {
  // Both inputs below were verified against live listings.
  assert.equal(marketplaceSlug("OpenCode Actions"), "opencode-actions")
  assert.equal(marketplaceSlug("Docker Login"), "docker-login")
  // The rest pins this function's own contract: lowercase, whitespace runs
  // become single hyphens, other characters are dropped, edges trimmed.
  assert.equal(marketplaceSlug("  Create   Pull Request! "), "create-pull-request")
  assert.equal(marketplaceSlug("v2 -- ready"), "v2-ready")
  assert.equal(marketplaceSlug("  "), "")
})

test("the slug for this repository's action.yml is the published URL segment", () => {
  const yaml = readFileSync(new URL("../action.yml", import.meta.url), "utf8")
  const name = /^name:\s*"(.*)"$/m.exec(yaml)?.[1]
  assert.ok(name, "action.yml has a quoted top-level name")
  assert.equal(marketplaceSlug(name), "opencode-actions")
})
