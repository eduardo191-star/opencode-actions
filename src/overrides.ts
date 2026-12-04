/**
 * Per-request overrides written in the message itself.
 *
 * A review is not one thing. The same diff read by a cheap model for a first
 * pass and by the deepest reasoning for a security-sensitive change are two
 * different requests, and the person asking knows which one they want. Today
 * that means editing the config repository, committing and waiting for the next
 * run — for a choice that only applies to this comment.
 *
 * So the comment can say it:
 *
 *     /bot review @free-pi/glm-5.3-flash#high
 *     /bot review --model free-pi/glm-5.3-flash --reasoning low
 *     /bot explain --reasoning high
 *
 * The grammar is deliberately small. `@provider/model` is what people already
 * type for a model name, `#variant` is how this project writes a reasoning
 * level, and `--flag value` is what everyone already knows. Anything that does
 * not match is left in the message: a comment is prose first, and a sentence
 * that happens to mention someone must not be read as a model.
 */

export interface RequestOverrides {
  /** `provider/model`, with the `#variant` already split off. */
  model?: string
  /** Reasoning level, from the `#variant` or `--reasoning`. */
  reasoning?: string
  /** The message with the overrides removed, ready for the prompt. */
  text: string
}

/** Levels this project uses. A wrong one is a typo, not a new level. */
const REASONING = new Set(["none", "minimal", "low", "medium", "high", "max"])
const normalizeReasoning = (value: string): string | undefined => {
  const lower = value.toLowerCase()
  if (lower === "off") return "none"
  return REASONING.has(lower) ? lower : undefined
}

/** `provider/model`, optionally `provider/model#variant`. A bare word is not a model. */
const MODEL = /^[a-z0-9][\w.-]*\/[\w.-]+(?:#[\w.-]+)?$/i

/**
 * Read the overrides out of a message and return what is left.
 *
 * Each rule consumes only its own tokens, so the surrounding prose survives.
 * The last value wins, the way the last assignment in a shell does.
 */
export function parseOverrides(body: string): RequestOverrides {
  if (!body) return { text: "" }

  let text = String(body)
  let model: string | undefined
  let reasoning: string | undefined

  // `--model x`, `--model=x`, `--reasoning high`, `--reasoning=high`.
  text = text.replace(/--model[=\s]+(\S+)/gi, (_match, value: string) => {
    if (MODEL.test(value)) model = value
    return ""
  })
  text = text.replace(/--reasoning[=\s]+(\w+)/gi, (_match, value: string) => {
    const level = normalizeReasoning(value)
    if (level) reasoning = level
    return ""
  })

  // `@provider/model` and `@provider/model#variant`. The leading space is part
  // of the match and is put back, so two words never run together.
  text = text.replace(/(^|[\s(])@([a-z0-9][\w.-]*\/[\w.-]+(?:#[\w.-]+)?)(?=\s|$|[),.!?])/gi, (_m, lead: string, value: string) => {
    if (!MODEL.test(value)) return `${lead}@${value}`
    model = value
    return lead
  })

  // A model may carry its level as `#variant`; split it so the two can be set
  // independently.
  if (model?.includes("#")) {
    const [name, variant] = model.split("#", 2)
    model = name
    if (variant) {
      const level = normalizeReasoning(variant)
      if (level) reasoning = level
    }
  }

  return { model, reasoning, text: text.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+$/gm, "").trim() }
}

/**
 * Apply an override to a compiled model id.
 *
 * `free-pi/glm-5.3-flash#max` is provider/model plus variant. A request
 * that names only a reasoning level keeps the model and changes the variant; one
 * that names a model keeps the configured variant unless it brought its own.
 */
export function resolveModel(configured: string | undefined, overrides: RequestOverrides): string | undefined {
  if (!overrides.model && !overrides.reasoning) return configured
  const [configuredBase, configuredVariant] = (configured ?? "").split("#")
  const base = overrides.model ?? configuredBase
  if (!base) return configured

  // A `#variant` inside `overrides.model` was already split into `reasoning`.
  const variant = overrides.reasoning ?? (overrides.model ? undefined : configuredVariant) ?? configuredVariant
  return variant ? `${base}#${variant}` : base
}
