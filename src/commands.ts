import type { BotConfig, CommandInvocation } from "./config.js"
import { bot as botLayer } from "./config.js"

export const KNOWN_COMMANDS = [
  "review",
  "fix",
  "explain",
  "test",
  "docs",
  "describe",
  "triage",
  "answer",
  "merge",
  "close",
  "reopen",
  "label",
  "assign",
  "implement",
  "continue",
  "rebase",
  "sync",
  "help",
  "stop",
] as const

export type KnownCommand = (typeof KNOWN_COMMANDS)[number]

const COMMAND_HELP: Record<KnownCommand, string> = {
  review: "Review the pull request (or a diff) and post findings.",
  fix: "Fix the reported problem and push a commit.",
  explain: "Explain what a file, diff or error means.",
  test: "Write or run tests for the change.",
  docs: "Update documentation for the change.",
  describe: "Rewrite the PR description from the actual diff.",
  triage: "Classify an issue: labels, severity and a plan.",
  answer: "Answer an issue question with repository context.",
  merge: "Merge the pull request, resolving conflicts first if needed (respects the merge permission).",
  continue: "Another pass on the working branch: fix what the last run left, amend the PR.",
  rebase: "Bring the branch up to date with its base and settle any conflict.",
  sync: "Rewrite the PR body and title from the current diff.",
  close: "Close an issue or pull request.",
  reopen: "Reopen an issue or pull request.",
  label: "Add or remove labels: `label +bug -docs`.",
  assign: "Assign users: `assign @user1 @user2`.",
  implement: "Implement an issue from scratch and open a PR.",
  help: "Show this command list.",
  stop: "Cancel the current run.",
}

/** Strip a fenced code block so commands quoted inside diffs do not trigger. */
function stripFences(body: string) {
  return body.replace(/```[\s\S]*?```/g, "")
}

export function parseCommand(body: string, config: BotConfig): CommandInvocation | null {
  return parseInvocation(body, config)
}

/** Every way the bot answers to, longest first so `@opencode-actions-bot-new` wins over `@opencode`. */
/**
 * Does a mention ask for a change to the code?
 *
 * This used to be deliberately narrow, and the narrowness was the bug: an
 * instruction phrased with a verb the list did not know ("aplica", "quita",
 * "elimina") fell through to `answer`, which only comments. The run ended in
 * seconds with no commit and no push, and looked like the bot ignoring the
 * request. The list now covers the common change verbs, and `parseInvocation`
 * defaults a non-question mention to `implement` anyway; this predicate is the
 * fast path that also recognises a polite question wrapped around a verb, as
 * in "¿puedes aplicar esto?". Spanish and English, accent-insensitive, because
 * "añade" and "anade" are the same request.
 *
 * A false positive is affordable — the implementer reads the issue and reports
 * that nothing needs changing. A false negative is not: the request is answered
 * in prose and nothing is written.
 */
export function wantsCodeChange(text: string): boolean {
  const flat = String(text ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
  // Two families: the words that ask for a change to existing code
  // (`implementa`, `arregla`, `corrige`) and the ones that ask for work to be
  // done with tools (`busca`, `descarga`, `instala`, `analiza`). Both are
  // requests to act; only a question is not, and a question is short and starts
  // with an interrogative.
  const imperative =
    /(^|\s)(implementa|implementar|implementalo|implementame|aplica|aplicar|aplicalo|aplicame|arregla|arreglar|arreglalo|corrige|corregir|corrigelo|soluciona|solucionalo|resuelve|resuelvelo|anade|anademe|agrega|agregale|crea|crealo|creame|escribe|escribelo|genera|generalo|refactoriza|migra|actualiza|actualizalo|modifica|modificalo|cambia|cambialo|haz|hazlo|realiza|desarrolla|busca|buscar|buscalo|descarga|descargar|descargalo|instala|instalar|instalalo|desencripta|desencriptar|desencriptalo|decrypt|descifra|descifrar|analiza|analizar|analizalo|depura|depurar|lanzar|lanza|ejecuta|ejecutar|prueba|probar|investiga|investigar|examina|examinar|comprueba|verifica|traduce|convierte|extrae|extraer|saca|empaqueta|publica|despliega|sube|envia|envíame|elimina|eliminar|eliminalo|quita|quitar|quitalo|borra|borrar|borralo|reemplaza|reemplazar|reemplazalo|sustituye|sustituir|pon|poner|ponlo|coloca|colocar|ajusta|ajustar|completa|completar|termina|terminar|renombra|renombrar|mueve|mover|copia|copiar|exporta|exportar|importa|importar|revierte|revertir|restaura|restaurar|apply|remove|delete|replace|set|put|make|finish|rename|move|copy|export|import|revert|restore|fix|implement|add|create|write|update|change|refactor|migrate|build|run|install|download|fetch|analyze|decrypt|extract|investigate|search|find|test|verify|check|deploy|publish|generate|write)(\b|$)/i.test(
      flat,
    )
  if (!imperative) return false

  // "Explica cómo funciona" and "por qué falla" contain no imperative above, but
  // be explicit about the questioning shape as well: a message that opens with
  // a question and never says what to change is an answer, not a run.
  const asks = /(^|\s)(explica|explicar|explicame|por que|porque|que hace|que es|como funciona|como se|donde esta|cuando|cuanto|puedes explicar|resume|resumir)/i.test(
    flat,
  )
  return !asks
}

/**
 * Does a mention ask a question rather than request work?
 *
 * A question is what `answer` is for. Everything else that is not a bare
 * acknowledgement is a request: "@bot aplica las sugerencias" has to edit, even
 * though "aplica" is not one of OpenCode's command words.
 */
export function looksLikeQuestion(text: string): boolean {
  const flat = String(text ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase()
  if (!flat) return false
  if (/[?¿]/.test(flat)) return true
  return /^(que|como|cual|cuando|donde|por que|porque|quien|what|how|why|when|where|which|who|explain|explica|explicame|explicar|resume|resumir|describes?|describe)\b/.test(
    flat,
  )
}

/** "Thanks" is a mention, not an instruction to change the tree. */
export function isAcknowledgement(text: string): boolean {
  const flat = String(text ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/, "")
  return /^(ok|okay|vale|bien|genial|perfecto|gracias|muchas gracias|mil gracias|thanks|thank you|thx|great|cool|nice|awesome|done|listo)$/.test(
    flat,
  )
}

export function botHandles(config: BotConfig): string[] {
  const layer = botLayer(config)
  const handles = new Set<string>()
  const name = (layer.name ?? "opencode-actions-bot-new").toLowerCase()
  handles.add(`@${name}`)
  for (const alias of layer.aliases ?? []) handles.add(alias.startsWith("@") ? alias.toLowerCase() : `@${alias.toLowerCase()}`)

  // The names people actually type. `aliases` is a suggestion, not the whole
  // vocabulary, and the worker already accepts any `@…bot` or `@…opencode` — so
  // refusing `@opencode-bot` here meant the run started and then skipped the
  // comment it was started for. That is the worst of both: a runner is paid for
  // and the person gets silence.
  const slug = (process.env.OPENCODE_APP_SLUG ?? "opencode-actions-bot-new").toLowerCase()
  handles.add(`@${slug}`)
  handles.add(`@${slug}[bot]`)
  // The app's short name, without the `-new` a re-registration left on the slug.
  handles.add(`@${slug.replace(/-new$/, "")}`)
  handles.add("@opencode-bot")

  return [...handles].sort((a, b) => b.length - a.length)
}

export function parseInvocation(body: string, config: BotConfig): CommandInvocation | null {
  if (!body) return null
  const layer = botLayer(config)
  const prefix = (layer.commands?.prefix ?? "/bot").toLowerCase()
  const cleaned = stripFences(body)
  const enabled = new Set(layer.commands?.enabled ?? KNOWN_COMMANDS)
  const handles = botHandles(config)

  const invocation = (command: string, args: string[], raw: string): CommandInvocation | null =>
    enabled.has(command) ? { command, args, raw, actor: "", source: "issue_comment" } : null

  for (const line of cleaned.split(/\r?\n/)) {
    const trimmed = line.trim()
    const lower = trimmed.toLowerCase()

    // A bare prefix is a request to be told what is available — typing `/` and
    // stopping is how anyone starts. Answering it with the list is the closest a
    // third-party app can get to GitHub's own command palette, which is closed to
    // apps: only GitHub's commands appear in it.
    if (lower === prefix || lower === `${prefix}/` || lower === "/") {
      const help = invocation("help", [], trimmed)
      if (help) return help
    }

    // `/bot review` and `/oc review`.
    if (lower.startsWith(prefix)) {
      const [head = "", ...args] = trimmed.slice(prefix.length).trim().split(/\s+/)
      if (!head) continue
      const found = invocation(head.replace(/^@/, "").toLowerCase(), args, trimmed)
      if (found) return found
      // An unknown word after the prefix is a mistyped command, not prose. It
      // used to `continue` — the bot said nothing at all, which is identical to
      // the bot being down. Answering with the list is the useful failure.
      const help = invocation("help", [], trimmed)
      if (help) return help
      continue
    }

    // `@opencode-actions-bot-new review`. A mention with no command is still a
    // mention, so it falls back to `answer`: "how does this work?" is the most
    // common thing anyone types at a bot, and it needs no keyword.
    for (const handle of handles) {
      const at = lower.indexOf(handle)
      if (at === -1) continue
      // Not `foo@bar.com` or `user@opencode-actions-bot`: the mention must be a
      // token of its own, or every email address would trigger a run.
      const before = lower.slice(Math.max(0, at - 1), at)
      const after = lower[at + handle.length] ?? " "
      if (before && !/[\s([{>|,;:!?"'`*_~-]/.test(before)) continue
      if (!/[\s,;:!?.()\[\]{}]/.test(after)) continue

      const rest = trimmed.slice(at + handle.length).trim().replace(/^[,;:!?.]+/, "").trim()
      // A mention followed by a slash is the same request as a bare prefix: the
      // person typed what they type everywhere else.
      if (!rest || rest === "/") {
        const help = invocation("help", [], trimmed)
        if (help) return help
      }
      const [head = "", ...args] = rest.split(/\s+/)
      const command = head.replace(/^[@/]+/, "").toLowerCase()

      if (command) {
        const found = invocation(command, args, trimmed)
        if (found) return found
      }
      // A mention with prose is a request, not a chat message. An instruction
      // whose verb nobody listed ("@bot aplica las sugerencias") used to become
      // `answer`, which only comments: the run finished in seconds with no
      // commit, which is indistinguishable from the bot ignoring the person.
      // Questions and bare acknowledgements still go to `answer`.
      if (wantsCodeChange(rest) || (!looksLikeQuestion(rest) && !isAcknowledgement(rest))) {
        const quoted = invocation("implement", [rest], trimmed)
        if (quoted) return quoted
      }
      // A bare mention, or a mention of something that is not a command.
      const answer = invocation("answer", rest ? [rest] : [], trimmed)
      if (answer) return answer
    }
  }
  return null
}

export interface ActorContext {
  login: string
  permission: string | null
  teams: string[]
}

export function canRun(config: BotConfig, invocation: CommandInvocation, actor: ActorContext): { ok: boolean; reason?: string } {
  const admins = botLayer(config).commands?.admins ?? []
  if (admins.includes(actor.login)) return { ok: true }

  const allowUsers = botLayer(config).commands?.allow_users ?? []
  const allowTeams = botLayer(config).commands?.allow_teams ?? []

  if (allowUsers.length === 0 && allowTeams.length === 0) {
    const min = botLayer(config).commands?.min_permission ?? "write"
    const rank: Record<string, number> = { read: 0, triage: 1, write: 2, maintain: 3, admin: 4 }
    const have = rank[actor.permission ?? "none"] ?? -1
    if (have >= (rank[min] ?? 2)) return { ok: true }
    return { ok: false, reason: `\`${actor.login}\` needs \`${min}\` permission to use commands.` }
  }

  if (allowUsers.includes(actor.login)) return { ok: true }
  if (allowTeams.some((team) => actor.teams.includes(team))) return { ok: true }
  return { ok: false, reason: `\`${actor.login}\` is not in \`commands.allow_users\` / \`allow_teams\`.` }
}

/**
 * The command list, as a person types it.
 *
 * This is the closest a third-party app can get to GitHub's `/` palette: that
 * menu is closed to apps, only GitHub's own commands appear in it. So the answer
 * is to make the text path complete — typing `/` alone, `/bot`, or a mention
 * with nothing after it returns this, and an unknown command returns it instead
 * of silence.
 *
 * Grouped by what the reader is trying to do, because a flat list of twenty
 * commands is a wall. The prefix shown is the one configured, not a hard-coded
 * `/bot`.
 */
export function helpText(config: BotConfig) {
  const prefix = botLayer(config).commands?.prefix ?? "/bot"
  const enabled = new Set(botLayer(config).commands?.enabled ?? KNOWN_COMMANDS)
  const model = botLayer(config).model?.id
  const groups: { title: string; commands: KnownCommand[] }[] = [
    {
      title: "Change the code",
      commands: ["implement", "fix", "continue", "test", "docs", "rebase"],
    },
    {
      title: "Read and describe",
      commands: ["review", "explain", "describe", "sync", "triage", "answer"],
    },
    {
      title: "Pull requests",
      commands: ["merge"],
    },
    {
      title: "Issue bookkeeping",
      commands: ["label", "assign", "close", "reopen", "stop"],
    },
    {
      title: "This menu",
      commands: ["help"],
    },
  ]

  const lines = [`### Commands`, "", `Write \`${prefix} <command>\` in a comment, or mention the bot. Examples:`, ""]
  lines.push("```")
  lines.push(`${prefix} fix the null check in loader.ts`)
  lines.push(`${prefix} review @free-pi/glm-5.3-flash#high`)
  lines.push(`${prefix} implement` + "   # on an issue: branch, PR, commits")
  lines.push("```")
  lines.push("")

  for (const group of groups) {
    const shown = group.commands.filter((command) => enabled.has(command))
    if (!shown.length) continue
    lines.push(`**${group.title}**`, "")
    for (const command of shown) {
      lines.push(`- \`${prefix} ${command}\` — ${COMMAND_HELP[command]}`)
    }
    lines.push("")
  }

  lines.push(
    "Choose a model for one request by naming it in the message:",
    "",
    "```",
    `@free-pi/glm-5.3-flash#high     # a model and a reasoning level`,
    `--reasoning low                       # only the level`,
    `--model free-pi/glm-5.3-flash   # only the model`,
    "```",
  )
  if (model) {
    // The per-task models matter more than the default: they are what actually
    // runs, and a reader choosing one for a single request needs to know the
    // starting point for the task they are about to ask for.
    lines.push("", `Configured: \`${model}\`.`)
    const tasks = botLayer(config).model?.tasks ?? {}
    const overrides = Object.entries(tasks).filter(([, value]) => value && value !== model)
    if (overrides.length) {
      lines.push("", "Per task:", "", ...overrides.map(([task, value]) => `- \`${task}\` → \`${value}\``))
    }
  }
  return lines.join("\n")
}

/**
 * Extract file/line references such as `src/app.ts:42` from free text so the
 * agent can be pointed at the exact location a reviewer means.
 */
export function extractReferences(body: string) {
  const refs: { path: string; line?: number }[] = []
  const pattern = /(?:^|\s)([\w./-]+\.\w{1,6})(?::(\d+))?/g
  for (const match of body.matchAll(pattern)) {
    const path = match[1]
    if (!path) continue
    if (path.includes("/") || path.includes(".")) {
      refs.push({ path, line: match[2] ? Number(match[2]) : undefined })
    }
  }
  return refs
}
