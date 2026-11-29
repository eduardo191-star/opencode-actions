/**
 * Installation token cache.
 *
 * Minting a token is three GitHub calls — sign a JWT, look up the installation,
 * exchange for a token — and the worker did all three for every event, twice
 * (once to acknowledge the comment, once to dispatch). A repository being busy
 * turns one comment into six calls before any work starts, and GitHub's
 * authenticated rate limit is shared with everything else the app does.
 *
 * A token is valid for an hour, so caching it is exactly the trade GitHub
 * documents. The entry is dropped five minutes early: a token that expires
 * mid-flight fails the dispatch, and a retry costs more than the call saved.
 *
 * Keyed per repository rather than per installation because that is what the
 * call sites have. Repositories in the same installation share a token on
 * GitHub's side, so a per-repository cache is slightly redundant and never
 * wrong.
 */

/** Stop using a token this long before GitHub expires it. */
const SAFETY_MS = 5 * 60 * 1000

export class TokenCache {
  constructor(state, env) {
    this.state = state
    this.storage = state.storage

    this.state.blockConcurrencyWhile(async () => {
      await this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS tokens (
        repo TEXT PRIMARY KEY,
        token TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )`)
    })
  }

  async fetch(request) {
    const url = new URL(request.url)
    const repo = url.searchParams.get("repo") ?? ""
    if (!repo) return Response.json({ error: "repo is required" }, { status: 400 })

    if (url.pathname === "/get") {
      const rows = await this.storage.sql
        .exec("SELECT token, expires_at FROM tokens WHERE repo = ?", repo)
        .toArray()
      const row = rows[0]
      if (!row) return Response.json({ token: null })
      if (Number(row.expires_at) - SAFETY_MS <= Date.now()) {
        await this.storage.sql.exec("DELETE FROM tokens WHERE repo = ?", repo)
        return Response.json({ token: null })
      }
      return Response.json({ token: row.token, expiresAt: Number(row.expires_at) })
    }

    if (url.pathname === "/put") {
      const token = url.searchParams.get("token") ?? ""
      const expiresAt = Number(url.searchParams.get("expires") ?? 0)
      if (!token || !Number.isFinite(expiresAt)) {
        return Response.json({ error: "token and expires are required" }, { status: 400 })
      }
      await this.storage.sql.exec(
        "INSERT INTO tokens (repo, token, expires_at) VALUES (?, ?, ?) ON CONFLICT(repo) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at",
        repo,
        token,
        expiresAt,
      )
      return Response.json({ stored: true })
    }

    if (url.pathname === "/drop") {
      await this.storage.sql.exec("DELETE FROM tokens WHERE repo = ?", repo)
      return Response.json({ dropped: true })
    }

    return new Response("not found", { status: 404 })
  }
}
