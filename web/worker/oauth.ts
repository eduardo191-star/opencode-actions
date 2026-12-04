/**
 * Signing in with GitHub, over OAuth with a callback.
 *
 * The bot is a GitHub App, so the same app that acts on repositories can also
 * authenticate a person: the app's `client_id` is public (it is in the redirect
 * URL), and the `client_secret` stays on the server. The result is a user access
 * token, which is *the person's* authority — it answers "what may this human see",
 * which is exactly what a dashboard of their repositories needs.
 *
 * The token is never sent to the browser. It is sealed into the session row and
 * every GitHub call from the API is made with it, so the UI can only do what the
 * signed-in person could do themselves.
 */

import { randomId, seal, sign, unseal, verifySignature } from "./crypto.js"

/** GitHub's endpoints, in one place so a mock in tests is a parameter. */
const AUTHORIZE_URL = "https://github.com/login/oauth/authorize"
const TOKEN_URL = "https://github.com/login/oauth/access_token"
const API = "https://api.github.com"

export interface Env {
  DB: D1Database
  ASSETS: Fetcher
  GITHUB_CLIENT_ID: string
  GITHUB_CLIENT_SECRET: string
  SESSION_SECRET: string
  TRACE_SECRET: string
  /** One Durable Object per run: the live room. */
  ROOM: DurableObjectNamespace
  CONFIG_REPO: string
  CONFIG_PATH: string
  BOT_REPO: string
}

export const COOKIE = "oc_session"
/** An hour is the token's life from GitHub; the cookie follows it. */
const SESSION_TTL_MS = 60 * 60 * 1000

/**
 * Where GitHub sends the person back to.
 *
 * Derived from the request instead of configured: the same Worker is reachable at
 * `workers.dev` and at a custom domain, and a redirect URL that names the wrong
 * one fails with `redirect_uri_mismatch` after the person has already approved.
 * Both must be registered on the app; whichever host served the login is the one
 * that called it.
 */
export function callbackUrl(url: URL): string {
  return `${url.origin}/api/auth/callback`
}

export function authorizeUrl(env: Env, url: URL, state: string): string {
  const params = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: callbackUrl(url),
    // No scopes: the token acts as the user with what they already have, and
    // `repo` would be a read/write grant on everything they can see. The app's
    // own installation token does the writing; this one only reads.
    scope: "read:user",
    state,
  })
  return `${AUTHORIZE_URL}?${params}`
}

export interface GithubUser {
  id: number
  login: string
  name: string | null
  avatar_url: string
}

export async function exchangeCode(env: Env, url: URL, code: string): Promise<{ token: string; scope: string } | { error: string }> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: callbackUrl(url),
    }),
  })

  const data = (await response.json()) as { access_token?: string; scope?: string; error?: string; error_description?: string }
  if (!data.access_token) {
    // GitHub answers 200 with an `error` body for a bad code, so the status is not
    // enough to tell success from failure.
    return { error: data.error_description ?? data.error ?? "GitHub did not return a token" }
  }
  return { token: data.access_token, scope: data.scope ?? "" }
}

export async function fetchUser(token: string): Promise<GithubUser | null> {
  const result = await fetchUserStatus(token)
  return result.user
}

export async function fetchUserStatus(token: string): Promise<{ user: GithubUser | null; unauthorized: boolean }> {
  const response = await fetch(`${API}/user`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": "opencode-actions-web",
    },
  })
  if (!response.ok) return { user: null, unauthorized: response.status === 401 }
  return { user: (await response.json()) as GithubUser, unauthorized: false }
}

/**
 * Create the session row and the cookie for it.
 *
 * The cookie is `id.expiry.signature`. The database row is the authority: deleting
 * it logs the browser out immediately, which is what a "sign out everywhere"
 * needs and what a self-contained JWT cannot do.
 */
export async function createSession(env: Env, user: GithubUser, token: string, scope: string): Promise<string> {
  const now = Date.now()
  const expires = now + SESSION_TTL_MS
  const id = randomId(32)

  await env.DB.prepare(
    `INSERT INTO users (github_id, login, name, avatar_url, last_seen_at)
     VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(github_id) DO UPDATE SET
       login = excluded.login,
       name = excluded.name,
       avatar_url = excluded.avatar_url,
       last_seen_at = datetime('now')`,
  )
    .bind(user.id, user.login, user.name, user.avatar_url)
    .run()

  const row = await env.DB.prepare("SELECT id FROM users WHERE github_id = ?").bind(user.id).first<{ id: number }>()
  if (!row) throw new Error("the user vanished between the upsert and the read")

  await env.DB.prepare(
    `INSERT INTO sessions (id, user_id, access_token, scope, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
  )
    // The same format SQLite writes (`YYYY-MM-DD HH:MM:SS`). Mixing it with ISO
    // 8601 breaks every comparison: `T` sorts after a space, so a row written as
    // `2026-11-30T02:00:00.000Z` looks later than `2026-11-30 03:00:00` and an
    // expired session reads as live.
    .bind(id, row.id, await seal(env.SESSION_SECRET, token), scope, sqliteNow(expires))
    .run()

  return sign(env.SESSION_SECRET, `${id}.${expires}`)
}

export interface Session {
  sessionId: string
  userId: number
  login: string
  token: string
}

/**
 * Resolve a cookie to a live session, or null.
 *
 * Every failure returns null rather than a specific reason: a caller cannot act
 * differently on "expired" versus "forged", and telling an attacker which one it
 * was is a small gift.
 */
export async function readSession(env: Env, cookie: string | undefined): Promise<Session | null> {
  if (!cookie) return null

  const value = await verifySignature(env.SESSION_SECRET, cookie)
  if (!value) return null

  const [id, expiry] = value.split(".")
  if (!id || !expiry) return null
  if (Number(expiry) < Date.now()) return null

  const row = await env.DB.prepare(
    `SELECT s.access_token, s.user_id, u.login
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = ? AND s.expires_at > datetime('now')`,
  )
    .bind(id)
    .first<{ access_token: string; user_id: number; login: string }>()
  if (!row) return null

  const token = await unseal(env.SESSION_SECRET, row.access_token)
  if (!token) return null

  return { sessionId: id, userId: row.user_id, login: row.login, token }
}

export async function destroySession(env: Env, sessionId: string): Promise<void> {
  await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(sessionId).run()
}

/** Remove sessions GitHub can no longer back, and the users nobody follows. */
/** `YYYY-MM-DD HH:MM:SS` in UTC, the format every timestamp in this schema uses. */
export function sqliteNow(at: number = Date.now()): string {
  return new Date(at).toISOString().replace("T", " ").slice(0, 19)
}

export async function pruneSessions(env: Env): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < datetime('now', '-1 day')"),
    env.DB.prepare(
      `DELETE FROM users WHERE id NOT IN (SELECT user_id FROM sessions)
       AND created_at < datetime('now', '-30 days')`,
    ),
  ])
}

export function cookieHeader(value: string, secure: boolean): string {
  // `HttpOnly` is the point of the whole design: a script cannot read the cookie,
  // and the token is not in it anyway. `SameSite=Lax` still allows the OAuth
  // redirect back, which a POST-triggered cookie would not.
  return [
    `${COOKIE}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    secure ? "Secure" : "",
  ]
    .filter(Boolean)
    .join("; ")
}

export function clearCookieHeader(secure = false): string {
  return [`${COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0", secure ? "Secure" : ""]
    .filter(Boolean)
    .join("; ")
}
