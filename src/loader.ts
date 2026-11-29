import { readFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { DEFAULT_CONFIG, type BotConfig } from "./config.js"
import { GitHub, parseRepo, type RepoRef } from "./github.js"

/** Deep merge that recurses into plain objects (config layers stack). */
export function mergeConfig(base: BotConfig, override: Partial<BotConfig>): BotConfig {
  return deepMerge(base, override) as BotConfig
}

export function deepMerge(base: any, override: any): any {
  if (override === undefined) return base
  if (Array.isArray(override)) return override
  if (isPlainObject(override) && isPlainObject(base)) {
    const out: Record<string, unknown> = { ...base }
    for (const [key, value] of Object.entries(override)) {
      out[key] = deepMerge((base as any)[key], value)
    }
    return out
  }
  return override
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export interface LoadConfigOptions {
  /** Local directory that may contain opencode-actions.yml (the checked-out repo). */
  workspace: string
  /** Filename inside the config repo. Defaults to opencode-actions.yml. */
  configPath?: string
  /** GitHub client, used when configRepo is set. */
  github?: GitHub
  /** "owner/repo" of a separate configuration repository. */
  configRepo?: string
  /** Ref of the config repository. */
  configRef?: string
  /** Config repo token, if it differs from the workflow token. */
  configToken?: string
  /** Inline JSON/YAML config from the action input. */
  inline?: string
}

/**
 * Resolution order (later wins):
 *   1. DEFAULT_CONFIG
 *   2. <workspace>/opencode-actions.yml
 *   3. config repo file (remote)
 *   4. inline JSON from the `config` input
 *   5. environment overrides (OPENCODE_BOT_MODEL, ...)
 */
export async function loadConfig(options: LoadConfigOptions): Promise<{ config: BotConfig; sources: string[] }> {
  let config = { ...DEFAULT_CONFIG }
  const sources: string[] = ["defaults"]

  const localPath = join(options.workspace, "opencode-actions.yml")
  if (existsSync(localPath)) {
    const text = await readFile(localPath, "utf8")
    config = mergeConfig(config, parseConfigText(text, localPath))
    sources.push("opencode-actions.yml")
  }

  if (options.configRepo) {
    const remote = await loadRemoteConfig(options)
    if (remote) {
      config = mergeConfig(config, remote.config)
      sources.push(`${options.configRepo}@${options.configRef ?? "default"}`)
    }
  }

  if (options.inline) {
    config = mergeConfig(config, parseConfigText(options.inline, "action input"))
    sources.push("input.config")
  }

  if (process.env.OPENCODE_BOT_MODEL) {
    config.bot = { ...config.bot, model: { ...config.bot?.model, id: process.env.OPENCODE_BOT_MODEL } }
  }
  if (process.env.OPENCODE_BOT_BASE_BRANCH) {
    config.bot = { ...config.bot, base_branch: process.env.OPENCODE_BOT_BASE_BRANCH }
  }

  return { config, sources }
}

async function loadRemoteConfig(options: LoadConfigOptions) {
  const github = options.github
  if (!github) throw new Error("A GitHub client is required to read the configuration repository")
  const ref = parseRepo(options.configRepo!)
  const path = options.configPath ?? "opencode-actions.yml"

  const direct = await github.getFile(ref, path, options.configRef)
  if (direct) return { config: parseConfigText(direct.content, `${options.configRepo}/${path}`) }

  // Fall back to the first yml/json file at the root so a minimal config repo just works.
  const entries = await github.listDir(ref, "", options.configRef)
  const candidate = entries.find((entry) => entry.type === "file" && /\.(ya?ml|json|jsonc)$/.test(entry.name))
  if (!candidate) throw new Error(`No ${path} found in ${options.configRepo}`)
  const file = await github.getFile(ref, candidate.path, options.configRef)
  if (!file) throw new Error(`Could not read ${candidate.path} from ${options.configRepo}`)
  return { config: parseConfigText(file.content, `${options.configRepo}/${candidate.path}`) }
}

/**
 * A tiny YAML subset parser. It covers what configuration files actually use:
 * nested maps, lists of scalars, block scalars and quoted strings. Full YAML
 * would drag in a dependency for no benefit; the JSON schema covers validation.
 */
export function parseYaml(text: string): unknown {
  const lines = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => !/^\s*#/.test(line) && line.trim() !== "")
  let index = 0

  const indentOf = (line: string) => line.match(/^ */)![0].length

  function parseBlock(minIndent: number): unknown {
    if (index >= lines.length) return null
    const first = lines[index]!
    const indent = indentOf(first)
    if (indent < minIndent) return null
    const isList = first.trim().startsWith("- ") || first.trim() === "-"
    return isList ? parseList(indent) : parseMap(indent)
  }

  function parseList(indent: number): unknown[] {
    const out: unknown[] = []
    while (index < lines.length) {
      const line = lines[index]!
      const currentIndent = indentOf(line)
      if (currentIndent !== indent || !line.trim().startsWith("-")) break
      const rest = line.trim().slice(1).trim()
      index++
      if (!rest) {
        out.push(parseBlock(indent + 1))
        continue
      }
      if (rest.includes(":") && !/^["'].*["']$/.test(rest)) {
        // Inline map entry: "- key: value" starts a map at this indent.
        const map: Record<string, unknown> = {}
        const [key = "", ...valueParts] = rest.split(":")
        const value = valueParts.join(":").trim()
        map[key.trim()] = value ? parseScalar(value) : parseBlock(indent + 1)
        // Consume sibling keys at deeper indent.
        while (index < lines.length && indentOf(lines[index]!) > indent && !lines[index]!.trim().startsWith("-")) {
          const sibling = lines[index]!
          const [k = "", ...v] = sibling.trim().split(":")
          const siblingValue = v.join(":").trim()
          map[k.trim()] = siblingValue ? parseScalar(siblingValue) : parseBlock(indentOf(sibling) + 1)
          index++
        }
        out.push(map)
        continue
      }
      out.push(parseScalar(rest))
    }
    return out
  }
  function parseMap(indent: number): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    while (index < lines.length) {
      const line = lines[index]!
      const currentIndent = indentOf(line)
      if (currentIndent !== indent) break
      const trimmed = line.trim()
      const colon = trimmed.indexOf(":")
      if (colon === -1) {
        index++
        continue
      }
      const key = trimmed.slice(0, colon).trim().replace(/^["']|["']$/g, "")
      const rest = trimmed.slice(colon + 1).trim()
      index++

      if (rest === "|" || rest === ">" || rest === "|-" || rest === ">-") {
        const blockLines: string[] = []
        while (index < lines.length && (indentOf(lines[index]!) > indent || lines[index]!.trim() === "")) {
          blockLines.push(lines[index]!.slice(Math.min(indentOf(lines[index]!), indent + 2)))
          index++
        }
        out[key] = blockLines.join(rest.startsWith(">") ? " " : "\n").trim()
        continue
      }
      if (!rest) {
        const next = index < lines.length ? indentOf(lines[index]!) : 0
        out[key] = next > indent ? parseBlock(next) : null
        continue
      }
      out[key] = parseScalar(rest)
    }
    return out
  }

  function parseScalar(value: string): unknown {
    const trimmed = value.trim()
    if (trimmed === "null" || trimmed === "~") return null
    if (trimmed === "true") return true
    if (trimmed === "false") return false
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed)
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
      return trimmed.slice(1, -1)
    }
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const inner = trimmed.slice(1, -1).trim()
      if (!inner) return []
      return splitFlow(inner).map((item) => parseScalar(item))
    }
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      // Accept both JSON and the unquoted `{ a: 1 }` form.
      try {
        return JSON.parse(trimmed)
      } catch {
        const inner = trimmed.slice(1, -1).trim()
        if (!inner) return {}
        const out: Record<string, unknown> = {}
        for (const part of splitFlow(inner)) {
          const colon = part.indexOf(":")
          if (colon === -1) continue
          out[part.slice(0, colon).trim()] = parseScalar(part.slice(colon + 1))
        }
        return out
      }
    }
    return trimmed
  }

  /** Split a flow collection on commas that are not inside quotes or nested brackets. */
  function splitFlow(input: string): string[] {
    const out: string[] = []
    let depth = 0
    let quote: string | null = null
    let current = ""
    for (const char of input) {
      if (quote) {
        current += char
        if (char === quote) quote = null
        continue
      }
      if (char === '"' || char === "'") {
        quote = char
        current += char
        continue
      }
      if (char === "[" || char === "{") depth++
      if (char === "]" || char === "}") depth--
      if (char === "," && depth === 0) {
        out.push(current.trim())
        current = ""
        continue
      }
      current += char
    }
    if (current.trim()) out.push(current.trim())
    return out
  }

  const result = parseBlock(0)
  return result ?? {}
}

export function parseConfigText(text: string, source: string): Partial<BotConfig> {
  const trimmed = text.trim()
  if (!trimmed) return {}
  try {
    if (trimmed.startsWith("{")) {
      const json = JSON.parse(trimmed)
      validateShape(json, source)
      return json
    }
    const parsed = parseYaml(trimmed) as Record<string, unknown>
    validateShape(parsed, source)
    return parsed as Partial<BotConfig>
  } catch (error) {
    throw new Error(`Invalid configuration in ${source}: ${(error as Error).message}`)
  }
}

function validateShape(value: unknown, source: string) {
  if (!isPlainObject(value)) throw new Error(`${source} must contain a mapping, not ${typeof value}`)
  if (value.version !== undefined && value.version !== 1) {
    throw new Error(`${source}: unsupported version ${String(value.version)} (expected 1)`)
  }
}

// ------------------------------------------------------------------- secrets

/**
 * Map configured provider credentials onto environment variables that
 * OpenCode understands. When `sources` provides a `provider:<name>` entry,
 * the caller has already exported the secret; this only builds the answers
 * for `opencode auth login`.
 */
export function providerAuthPlan(config: BotConfig): {
  provider: string
  method?: string
  answers: Record<string, string>
}[] {
  const plan: { provider: string; method?: string; answers: Record<string, string> }[] = []
  for (const [provider, spec] of Object.entries(config.bot?.secrets?.providers ?? {})) {
    const answers: Record<string, string> = { ...(spec.answers ?? {}) }
    if (spec.token_env) {
      const value = process.env[spec.token_env]
      if (value) {
        answers.key = value
        answers.token = value
        answers.apiKey = value
        answers.api_key = value
      }
    }
    plan.push({ provider, method: spec.method, answers })
  }
  return plan
}

/** Export `secrets.env` mappings: config value names the GitHub secret. */
export function resolveSecretEnv(config: BotConfig): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [variable, secretName] of Object.entries(config.bot?.secrets?.env ?? {})) {
    const value = process.env[secretName] ?? process.env[variable]
    if (value) out[variable] = value
  }
  return out
}

export type { RepoRef }
