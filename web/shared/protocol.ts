/**
 * The protocol lives in `src/` because the bot emits it and the bot has one
 * `rootDir`. This file re-exports it so the web app imports a stable path
 * instead of reaching across directories with `../../`, which changes if either
 * half moves.
 */
export * from "../../src/protocol.js"
