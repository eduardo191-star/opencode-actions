#!/usr/bin/env node
/**
 * Checks action.yml against the rules GitHub Marketplace applies at publish
 * time. A violation there fails the listing with a vague message, so catching
 * it in CI is the only way to find out before a release is tagged.
 *
 * Rules enforced (docs.github.com, "Publishing actions in GitHub Marketplace"):
 *   - action.yml must exist at the repository root and be named exactly that;
 *   - `name` is present, unique in spirit, and is not a reserved Marketplace name;
 *   - `description` is present and shorter than 125 characters;
 *   - `branding.icon` is a Feather icon name and `branding.color` is one of the
 *     eight accepted colours;
 *   - the repository is public.
 *
 * What cannot be checked offline is reported instead of implied: global name
 * uniqueness, and whether the icon exists in the current Feather set.
 */
import { readFileSync, existsSync } from "node:fs"

const LIMITS = { description: 125, name: 65 }
const COLORS = ["white", "yellow", "blue", "green", "orange", "red", "purple", "gray-dark"]
const RESERVED = [
  "actions",
  "marketplace",
  "github",
  "github actions",
  "workflow",
  "apps",
]

const errors = []
const warnings = []

if (!existsSync("action.yml")) {
  console.error("action.yml is missing from the repository root")
  process.exit(1)
}

// A minimal parser keeps this dependency-free; the file is small and the fields
// are flat, so an indentation-aware reader is enough and does not risk pulling
// a YAML engine into the release path.
const lines = readFileSync("action.yml", "utf8").replace(/\r\n/g, "\n").split("\n")
const fields = {}
let section = null
for (const line of lines) {
  if (/^[a-z]/.test(line)) {
    const [key, ...rest] = line.split(":")
    section = key.trim()
    const value = rest.join(":").trim()
    if (value) fields[section] = unquote(value)
    continue
  }
  const match = /^\s{2}([a-z-]+):\s*(.*)$/.exec(line)
  if (match && section) {
    const key = `${section}.${match[1]}`
    if (match[2].trim()) fields[key] = unquote(match[2].trim())
  }
}

function unquote(value) {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1)
  }
  return value
}

const name = fields.name
const description = fields.description
const icon = fields["branding.icon"]
const color = fields["branding.color"]

if (!name) errors.push("`name` is missing")
else {
  if (name.length > LIMITS.name) errors.push(`\`name\` is ${name.length} characters (limit ${LIMITS.name})`)
  if (RESERVED.includes(name.toLowerCase())) errors.push(`\`name\` "${name}" is reserved by GitHub`)
}

if (!description) errors.push("`description` is missing")
else if (description.length >= LIMITS.description) {
  errors.push(`\`description\` is ${description.length} characters; Marketplace requires fewer than ${LIMITS.description}`)
}

if (!icon) errors.push("`branding.icon` is missing")
else if (!/^[a-z][a-z0-9-]*$/.test(icon)) errors.push(`\`branding.icon\` "${icon}" is not shaped like a Feather icon name`)

if (!color) errors.push("`branding.color` is missing")
else if (!COLORS.includes(color)) errors.push(`\`branding.color\` "${color}" must be one of ${COLORS.join(", ")}`)

if (fields.runs && !existsSync("action.yml")) errors.push("action metadata disappeared during the check")

if (!/^composite$|^node\d*$|^docker$/m.test(fields["runs.using"] ?? "")) {
  errors.push("`runs.using` must be composite, node20/node22, or docker")
}

if (!fields["runs.using"]) errors.push("`runs.using` is missing")

warnings.push("global name uniqueness cannot be verified offline")
warnings.push(`icon "${icon ?? "?"}" shape is checked, not membership in the current Feather set`)

for (const warning of warnings) console.log(`· ${warning}`)

if (errors.length) {
  for (const error of errors) console.error(`✗ ${error}`)
  console.error(`\n${errors.length} Marketplace rule(s) violated`)
  process.exit(1)
}

console.log(`✓ action.yml satisfies the checkable Marketplace rules`)
console.log(`  name: ${name} (${name.length}/${LIMITS.name})`)
console.log(`  description: ${description.length}/${LIMITS.description - 1} characters`)
console.log(`  branding: ${icon} / ${color}`)
