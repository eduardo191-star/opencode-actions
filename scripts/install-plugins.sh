#!/usr/bin/env bash
# Install and register the plugins the repository asked for.
set -euo pipefail

# Install globally so OpenCode resolves the package from node_modules, which is
# the only location the plugin runtime supports.
for pkg in $PLUGINS; do
  echo "→ installing $pkg"
  npm install -g "$pkg" --no-audit --no-fund --loglevel=error
done

# Register each plugin in the OpenCode config without clobbering an existing
# file. The package postinstall normally does this, but npm blocks lifecycle
# scripts unless they are approved, so do it here.
node - <<'NODE'
const { readFileSync, writeFileSync, existsSync, mkdirSync } = require("node:fs")
const { join } = require("node:path")
const dir = join(process.env.HOME, ".config", "opencode")
const file = join(dir, "opencode.json")
mkdirSync(dir, { recursive: true })

let config = {}
if (existsSync(file)) {
  try {
    config = JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error.message}`)
  }
}
const plugins = new Set(Array.isArray(config.plugins) ? config.plugins : [])
for (const pkg of (process.env.PLUGINS || "").split(/\s+/).filter(Boolean)) plugins.add(pkg)
config.plugins = [...plugins]
writeFileSync(file, JSON.stringify(config, null, 2) + "\n")
console.log("registered plugins:", config.plugins.join(", "))
NODE

# The plugin imports @opencode/plugin at runtime, so it can only be loaded from
# inside an OpenCode install. Verify the package and its entry point exist, then
# let OpenCode resolve it.
node - <<'NODE'
const { execSync } = require("node:child_process")
const { existsSync } = require("node:fs")
const { join } = require("node:path")
const root = execSync("npm root -g").toString().trim()
for (const pkg of (process.env.PLUGINS || "").split(/\s+/).filter(Boolean)) {
  const dir = join(root, pkg.replace(/@latest$/, ""))
  if (!existsSync(dir)) throw new Error(`plugin not installed: ${pkg}`)
  const entry = join(dir, "dist", "index.js")
  if (!existsSync(entry)) throw new Error(`plugin entry point missing: ${entry}`)
  console.log("verified", pkg)
}
NODE
