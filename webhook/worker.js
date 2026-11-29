/**
 * GitHub App webhook receiver, for Cloudflare Workers (free tier).
 *
 * Why this exists: a new repository has no workflows, so nothing inside it can
 * install the bot. GitHub Actions cannot watch for "a repository was created"
 * from another repository — only an app webhook can. That needs one public URL,
 * and this is the smallest thing that can be one.
 *
 * It does one job: verify the signature, and when an installation or its
 * repositories change, dispatch the existing Install workflow. The installer
 * already knows how to discover and write, so it stays the single source of
 * truth and this file never touches a repository directly.
 *
 * No dependencies, no build step: WebCrypto and fetch are all it uses.
 */

const encoder = new TextEncoder()

/** Strip the PEM armour and decode the DER body. */
function pemToBytes(pem) {
  const body = pem.replace(/\\n/g, "\n").replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")
  const binary = atob(body)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes.buffer
}

function base64url(bytes) {
  let binary = ""
  const view = new Uint8Array(bytes)
  for (const byte of view) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")
}

/**
 * Verify `X-Hub-Signature-256`.
 *
 * GitHub signs the raw body with HMAC-SHA256 and the app's webhook secret. The
 * comparison happens inside WebCrypto, so it is constant time and a forged
 * request cannot learn how much of the digest it guessed.
 */
export async function verifySignature(secret, body, header) {
  if (!secret || !header) return false
  const expected = header.startsWith("sha256=") ? header.slice(7) : header
  if (!/^[0-9a-f]{64}$/i.test(expected)) return false

  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"])
  const signature = new Uint8Array(expected.match(/../g).map((pair) => parseInt(pair, 16)))
  return crypto.subtle.verify("HMAC", key, signature, encoder.encode(body))
}

/**
 * The app JWT: RS256, backdated a minute, valid for nine.
 *
 * A worker is stateless and short-lived, so the token is minted per request
 * rather than cached; that also means a leaked token dies with the request.
 */
export async function appJwt(appId, privateKey, now = Date.now()) {
  const issued = Math.floor(now / 1000)
  const header = base64url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })))
  const payload = base64url(encoder.encode(JSON.stringify({ iat: issued - 60, exp: issued + 540, iss: String(appId) })))

  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToBytes(privateKey),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(`${header}.${payload}`))
  return `${header}.${payload}.${base64url(signature)}`
}

/**
 * Which events mean "a repository needs the bot".
 *
 * Three separate causes, and all three matter:
 *   - `installation` / `installation_repositories`: the grant changed, which is
 *     the install itself or a newly granted repository;
 *   - `repository`: a repository was created or forked. GitHub delivers this to
 *     the app for every repository the installation covers, so a fork made a
 *     second ago is caught here, with no clock and no polling;
 *   - `push`: a repository that had the bot removed gets it repaired on the
 *     next commit, which is the one signal a deleted workflow cannot suppress.
 */
export function shouldInstall(event) {
  if (event === "installation") return true
  if (event === "installation_repositories") return true
  if (event === "repository") return true
  if (event === "push") return true
  return false
}

/** Events that only make sense when they describe a repository lifecycle change. */
export function repositoryActionWorthInstalling(action) {
  return ["created", "publicized", "renamed", "transferred", "edited"].includes(action)
}

async function github(path, jwt, options = {}) {
  const response = await fetch(`https://api.github.com${path}`, {
    ...options,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${jwt}`,
      "user-agent": "opencode-actions-webhook",
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...options.headers,
    },
  })
  return response
}

/**
 * Ask the Install workflow to run.
 *
 * The token comes from the installation that covers the target repository, not
 * from the installation in the payload: an owner may have several installations
 * and the one triggered here might not include the bot's own repository.
 */
export async function dispatchInstall(env, reason) {
  const jwt = await appJwt(env.APP_ID, env.APP_PRIVATE_KEY)
  const installation = await github(`/repos/${env.TARGET_REPO}/installation`, jwt)
  if (!installation.ok) {
    return { ok: false, status: installation.status, error: `no installation covers ${env.TARGET_REPO}` }
  }
  const { id } = await installation.json()
  const token = await github(`/app/installations/${id}/access_tokens`, jwt, { method: "POST" })
  if (!token.ok) return { ok: false, status: token.status, error: "could not mint an installation token" }
  const { token: value } = await token.json()

  const dispatch = await github(`/repos/${env.TARGET_REPO}/dispatches`, value, {
    method: "POST",
    body: JSON.stringify({ event_type: "install-requested", client_payload: { reason } }),
  })
  return { ok: dispatch.ok, status: dispatch.status, error: dispatch.ok ? undefined : await dispatch.text() }
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") return new Response("method not allowed", { status: 405 })

    const body = await request.text()
    const valid = await verifySignature(env.WEBHOOK_SECRET, body, request.headers.get("x-hub-signature-256"))
    // A wrong signature is a 401 and nothing else happens: the body is never
    // parsed before it is trusted.
    if (!valid) return new Response("invalid signature", { status: 401 })

    const event = request.headers.get("x-github-event") ?? ""
    if (!shouldInstall(event)) return new Response(null, { status: 204 })

    let payload = {}
    try {
      payload = JSON.parse(body)
    } catch {
      return new Response("invalid json", { status: 400 })
    }

    // `repository` and `push` fire constantly for unrelated reasons; only a
    // lifecycle change is worth a run.
    if (event === "repository" && !repositoryActionWorthInstalling(payload.action)) {
      return new Response(null, { status: 204 })
    }
    if (event === "push" && payload.deleted) return new Response(null, { status: 204 })

    const reason = `${event}:${payload.action ?? "n/a"}`
    try {
      const result = await dispatchInstall(env, reason)
      if (!result.ok) {
        console.error(`dispatch failed: ${result.error}`)
        return Response.json({ ok: false, reason, error: result.error }, { status: 502 })
      }
      return Response.json({ ok: true, reason }, { status: 202 })
    } catch (error) {
      console.error(`webhook error: ${error.message}`)
      return Response.json({ ok: false, reason, error: error.message }, { status: 500 })
    }
  },
}
