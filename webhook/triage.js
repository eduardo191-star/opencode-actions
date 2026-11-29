/**
 * The triage decision, made in Cloudflare.
 *
 * Not every event needs an agent. Three of the things the bot does are
 * classification: is this comment a request or a remark, does this issue ask for
 * a change or a question, is this failure the bot's own. Today each one costs a
 * runner, a checkout, a model call and minutes — for an answer that a small model
 * reaches in a second, or that a rule reaches in microseconds.
 *
 * So the worker decides *what* an event wants, and GitHub does the work. The
 * decision travels with the dispatch as `intent`, which the CLI uses instead of
 * re-deriving it from the payload.
 *
 * The order is deliberate: rules first, model second, and a failure of either
 * falls back to the safe answer rather than blocking a delivery. A classifier
 * that is down must not stop the bot from replying to a command.
 */

/**
 * Intents the CLI understands. Kept small on purpose: this is a router, and
 * every value here is a branch someone has to maintain on both sides.
 */
export const INTENTS = {
  /** Answer the comment; the command itself says more. */
  command: "command",
  /** Read the issue and change the code on a work branch. */
  implement: "implement",
  /** Read the issue and explain what it needs, without writing. */
  triage: "triage",
  /** Answer a question about the code or the report. */
  answer: "answer",
  /** Diagnose a failing workflow and open a fix. */
  autofix: "autofix",
  /** Review the pull request. */
  review: "review",
}

/** Commands that never write, and so never need a checkout that can. */
const READ_ONLY = new Set(["review", "explain", "test", "docs", "describe", "triage", "answer", "help", "sync"])

/**
 * The command in a comment, if there is one.
 *
 * Exported because the worker already decides whether a comment mentions the bot;
 * this reads what it asked for, which is the part that says whether a runner has
 * to allow writes at all.
 */
export function commandOf(body, prefix = "/bot") {
  const clean = String(body ?? "").replace(/```[\s\S]*?```/g, "")
  const match = new RegExp(`(?:^|\\s)(?:/bot|/oc)\\s+([a-z][a-z-]*)`, "i").exec(clean)
  return match ? match[1].toLowerCase() : null
}

/**
 * Rule-based triage: the cases a person can settle without a model.
 *
 * Returns null when the rules do not cover the event, which is what asks for the
 * model. Most traffic never gets that far.
 */
export function triageByRule(event, payload) {
  if (event === "issue_comment" || event === "pull_request_review_comment") {
    const command = commandOf(payload?.comment?.body)
    if (command) {
      // A command names its own task; the comment does not have to be read.
      if (command === "implement") return { intent: INTENTS.implement, reason: "command:implement" }
      if (command === "triage") return { intent: INTENTS.triage, reason: "command:triage" }
      return { intent: INTENTS.command, reason: `command:${command}`, command, readOnly: READ_ONLY.has(command) }
    }
    // A bare mention with no command: the words decide, and that is the model's
    // job unless they are unambiguous.
    const body = String(payload?.comment?.body ?? "").toLowerCase()
    if (/\b(fix|implement|add|create|change|update|refactor)\b/.test(body)) return { intent: INTENTS.implement, reason: "keyword:change" }
    if (/\b(why|how|what|explain|\?)\b/.test(body)) return { intent: INTENTS.answer, reason: "keyword:question" }
    return null
  }

  if (event === "issues") {
    // Opening an issue is the Copilot gesture, and the worker already routed it;
    // whether it asks for code or a question is the model's judgement.
    return null
  }

  if (event === "pull_request") return { intent: INTENTS.review, reason: "pull request" }
  if (event === "workflow_run") return { intent: INTENTS.autofix, reason: "failing workflow" }
  return null
}

const CLASSIFY_SCHEMA = {
  type: "object",
  properties: {
    intent: { type: "string", enum: ["implement", "triage", "answer"] },
    confidence: { type: "number" },
    reason: { type: "string" },
  },
  required: ["intent", "confidence", "reason"],
}

/**
 * Ask Workers AI what an issue or a mention is asking for.
 *
 * `llama-3.1-8b-instruct` is 860 million parameters of intent classification, not
 * a reviewer: it reads a paragraph and picks one of three words. Running it here
 * costs nothing per event in wall time and keeps the expensive model for the work
 * that needs it.
 *
 * A missing binding, a quota error or an unparseable answer all return null, and
 * null means "let the CLI decide" — the behaviour before this existed.
 */
export async function triageByModel(env, event, payload) {
  if (!env.AI) return null

  const text =
    event === "issues"
      ? `Title: ${payload?.issue?.title ?? ""}\n\n${String(payload?.issue?.body ?? "").slice(0, 2000)}`
      : String(payload?.comment?.body ?? "").slice(0, 2000)
  if (!text.trim()) return null

  try {
    const answer = await env.AI.run("@cf/meta/llama-3.1-8b-instruct", {
      messages: [
        {
          role: "system",
          content:
            "You classify a GitHub issue or comment. Reply with JSON only. " +
            '"implement" means the text asks for a code change. "triage" means it reports a problem but asks for no change. ' +
            '"answer" means it asks a question.',
        },
        { role: "user", content: text },
      ],
      response_format: { type: "json_schema", json_schema: CLASSIFY_SCHEMA },
      max_tokens: 120,
    })

    const parsed = typeof answer.response === "string" ? JSON.parse(answer.response) : answer.response
    if (!parsed || !Object.values(INTENTS).includes(parsed.intent)) return null
    return { intent: parsed.intent, reason: `model:${parsed.reason ?? ""}`.slice(0, 120), confidence: Number(parsed.confidence ?? 0) }
  } catch (error) {
    // Quota, model, or shape: the run still happens, it just decides for itself.
    console.error(`triage model unavailable: ${error.message}`)
    return null
  }
}

/**
 * Decide what an accepted event wants.
 *
 * Rules, then the model, then the CLI. The reason travels into the log so a
 * surprising decision can be traced to the thing that made it.
 */
export async function triage(env, event, payload, options = {}) {
  const byRule = triageByRule(event, payload)
  if (byRule) return byRule

  if (options.useModel === false) return null
  return triageByModel(env, event, payload)
}
