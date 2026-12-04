/**
 * GitHub, as this Worker calls it.
 *
 * Two credentials are in play and they are not interchangeable:
 *
 *   - the **user's OAuth token** answers "what may this person see". It lists
 *     their repositories and their permission on each. It is what the dashboard
 *     trusts for access, because the app is installed on far more repositories
 *     than any one person should be able to configure.
 *   - the **installation token** is what acts on repositories: creating a
 *     workflow dispatch, reading a file the app was granted. Minted per call from
 *     the app credentials, never stored.
 *
 * Checking a person's access with the installation token would let anyone who can
 * sign in configure every repository the app touches. That is the mistake this
 * file exists to avoid, so the two are separate functions with separate names.
 */

const API = "https://api.github.com"
const UA = "opencode-actions-web"

export interface GithubResponse<T> {
  ok: boolean
  status: number
  data: T | null
  /** GitHub's message, when it explained itself. */
  message?: string
}

async function call<T>(path: string, token: string, init: RequestInit = {}): Promise<GithubResponse<T>> {
  const response = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": UA,
      "x-github-api-version": "2022-11-28",
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  })

  // A 204 has no body, and calling `.json()` on it throws — which would turn a
  // successful delete into an error.
  if (response.status === 204) return { ok: true, status: 204, data: null as T }

  let data: unknown = null
  const text = await response.text()
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = text
    }
  }

  if (!response.ok) {
    const message = (data as { message?: string } | null)?.message ?? (typeof data === "string" ? data : response.statusText)
    return { ok: false, status: response.status, data: null, message }
  }
  return { ok: true, status: response.status, data: data as T }
}

// ------------------------------------------------------------ as the person

export interface Repo {
  full_name: string
  name: string
  owner: { login: string }
  private: boolean
  default_branch: string
  permissions?: { admin?: boolean; maintain?: boolean; push?: boolean; triage?: boolean; pull?: boolean }
}

/**
 * Every repository the person can see, with their permission on it.
 *
 * `/user/repos` rather than `/installation/repositories`: the first is scoped to
 * the human and already carries `permissions`, which is exactly the question the
 * dashboard asks. It also includes public repositories the app was never
 * installed on, so the caller filters on what the app can actually reach.
 */
export async function listUserRepos(token: string): Promise<Repo[]> {
  const repos: Repo[] = []
  for (let page = 1; page <= 10; page += 1) {
    const response = await call<Repo[]>(`/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member&page=${page}`, token)
    if (!response.ok || !response.data) break
    repos.push(...response.data)
    if (response.data.length < 100) break
  }
  return repos
}

/** The person's permission on one repository, or null when they cannot see it. */
export async function userPermission(token: string, fullName: string): Promise<string | null> {
  const response = await call<Repo>(`/repos/${fullName}`, token)
  if (!response.ok || !response.data) return null

  const permissions = response.data.permissions ?? {}
  if (permissions.admin) return "admin"
  if (permissions.maintain) return "maintain"
  if (permissions.push) return "push"
  if (permissions.triage) return "triage"
  if (permissions.pull) return "pull"
  return null
}

export interface FileContent {
  content: string
  sha: string
}

export async function readFile(token: string, repo: string, path: string, ref?: string): Promise<FileContent | null> {
  const query = ref ? `?ref=${encodeURIComponent(ref)}` : ""
  const response = await call<{ content?: string; sha?: string; encoding?: string }>(`/repos/${repo}/contents/${path}${query}`, token)
  if (!response.ok || !response.data?.content || !response.data.sha) return null

  // GitHub returns base64 with newlines in it, which `atob` tolerates but the
  // decode does not unless they are removed first.
  const clean = response.data.content.replace(/\s/g, "")
  const binary = atob(clean)
  // `atob` yields Latin-1; a file with an accent would be mangled, so the bytes
  // are reassembled and decoded as UTF-8.
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return { content: new TextDecoder().decode(bytes), sha: response.data.sha }
}

export async function writeFile(
  token: string,
  repo: string,
  path: string,
  content: string,
  message: string,
  sha: string | undefined,
  branch?: string,
): Promise<{ sha: string } | null> {
  const body: Record<string, unknown> = {
    message,
    // btoa on a UTF-8 string is wrong for anything above Latin-1: build the bytes
    // first, then encode them. Chunked on purpose -- spreading a 100 KB file into
    // `String.fromCharCode` overflows the argument limit and throws.
    content: toBase64(new TextEncoder().encode(content)),
    ...(sha ? { sha } : {}),
    ...(branch ? { branch } : {}),
  }
  const response = await call<{ content?: { sha?: string } }>(`/repos/${repo}/contents/${path}`, token, {
    method: "PUT",
    body: JSON.stringify(body),
  })
  const next = response.data?.content?.sha
  return response.ok && next ? { sha: next } : null
}

// ---------------------------------------------------- as the installation

/**
 * Mint the app's installation token, using the JWT the app signs for itself.
 *
 * Kept here rather than reusing the bot's `src/app-auth.ts` because this is a
 * Cloudflare Worker: it has WebCrypto and no Node, and importing the bot's module
 * would pull in its filesystem access at build time.
 */
async function appJwt(appId: string, privateKey: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))
  const body = base64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }))
  const unsigned = `${header}.${body}`

  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(privateKey),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned))
  return `${unsigned}.${base64urlBytes(new Uint8Array(signature))}`
}

function toBase64(bytes: Uint8Array): string {
  let binary = ""
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function base64url(text: string): string {
  return base64urlBytes(new TextEncoder().encode(text))
}

function base64urlBytes(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function wrapPkcs1InPkcs8(pkcs1: ArrayBuffer): ArrayBuffer {
  const der = new Uint8Array(pkcs1)
  const algId = new Uint8Array([0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00])
  const version = new Uint8Array([0x02, 0x01, 0x00])

  const encodeLength = (len: number): number[] => {
    if (len < 0x80) return [len]
    const bytes: number[] = []
    let n = len
    while (n > 0) {
      bytes.unshift(n & 0xff)
      n >>= 8
    }
    return [0x80 | bytes.length, ...bytes]
  }

  const octetLen = encodeLength(der.length)
  const octet = new Uint8Array(1 + octetLen.length + der.length)
  octet[0] = 0x04
  octet.set(octetLen, 1)
  octet.set(der, 1 + octetLen.length)

  const innerLen = version.length + algId.length + octet.length
  const seqLen = encodeLength(innerLen)
  const pkcs8 = new Uint8Array(1 + seqLen.length + innerLen)
  let offset = 0
  pkcs8[offset++] = 0x30
  pkcs8.set(seqLen, offset)
  offset += seqLen.length
  pkcs8.set(version, offset)
  offset += version.length
  pkcs8.set(algId, offset)
  offset += algId.length
  pkcs8.set(octet, offset)
  return pkcs8.buffer
}

function pemToDer(pem: string): ArrayBuffer {
  const normalized = pem.replace(/\\n/g, "\n")
  const isPkcs1 = /-----BEGIN RSA PRIVATE KEY-----/.test(normalized)
  const body = normalized.replace(/-----[^-]+-----/g, "").replace(/\s/g, "")
  const binary = atob(body)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return isPkcs1 ? wrapPkcs1InPkcs8(bytes.buffer) : bytes.buffer
}

export interface Installation {
  id: number
  account: string
  repositorySelection: "all" | "selected"
}

export async function installationFor(privateKey: string, appId: string, owner: string): Promise<Installation | null> {
  const jwt = await appJwt(appId, privateKey)
  const response = await call<{ id: number; account: { login: string }; repository_selection: "all" | "selected" }[]>(
    "/app/installations?per_page=100",
    jwt,
  )
  if (!response.ok || !response.data) return null
  const found = response.data.find((installation) => installation.account.login.toLowerCase() === owner.toLowerCase())
  return found ? { id: found.id, account: found.account.login, repositorySelection: found.repository_selection } : null
}

export async function installationToken(privateKey: string, appId: string, installationId: number): Promise<string | null> {
  const jwt = await appJwt(appId, privateKey)
  const response = await call<{ token: string }>(`/app/installations/${installationId}/access_tokens`, jwt, { method: "POST" })
  return response.ok ? (response.data?.token ?? null) : null
}

// ------------------------------------------------------- the bot's surfaces

/**
 * Ask GitHub to start a run of the bot.
 *
 * `repository_dispatch` is the same entry point the webhook worker uses, so a
 * button in the dashboard and a comment on an issue travel the identical path:
 * one workflow, one shape of payload, one place a bug can be.
 */
export async function dispatchBot(
  token: string,
  repo: string,
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; message?: string }> {
  const response = await call<unknown>(`/repos/${repo}/dispatches`, token, {
    method: "POST",
    body: JSON.stringify({ event_type: "bot-event", client_payload: payload }),
  })
  return { ok: response.ok, message: response.message }
}

export interface ActionsRun {
  id: number
  name: string
  status: string
  conclusion: string | null
  created_at: string
  updated_at: string
  html_url: string
  event: string
  head_branch: string | null
  run_started_at: string
}

export async function listRuns(token: string, repo: string, limit = 20): Promise<ActionsRun[]> {
  const response = await call<{ workflow_runs: ActionsRun[] }>(`/repos/${repo}/actions/runs?per_page=${limit}`, token)
  return response.ok ? (response.data?.workflow_runs ?? []) : []
}

export async function cancelRun(token: string, repo: string, runId: number): Promise<boolean> {
  const response = await call<unknown>(`/repos/${repo}/actions/runs/${runId}/cancel`, token, { method: "POST" })
  return response.ok
}

/**
 * The raw log of a run, as a zip GitHub redirects to.
 *
 * Workers cannot unzip, so this is used only to hand the browser a temporary
 * link. The trace endpoint exists precisely because parsing this text is worse:
 * the runner's structured events are what the timeline renders.
 */
export async function runLogUrl(token: string, repo: string, runId: number): Promise<string | null> {
  const response = await fetch(`${API}/repos/${repo}/actions/runs/${runId}/logs`, {
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": UA },
    redirect: "manual",
  })
  if (response.status !== 302) return null
  return response.headers.get("location")
}

export { call as githubCall }
