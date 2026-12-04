/**
 * GitHub App webhook receiver, for Cloudflare Workers (free tier).
 *
 * Two jobs, and the second is the interesting one.
 *
 * 1. A repository appeared: a new installation, a granted repository, a fork or
 *    a creation. Dispatch the Install workflow. Nothing inside a brand-new
 *    repository can install itself, so this has to come from outside.
 *
 * 2. Any other event that the bot acts on: instead of letting GitHub fire a
 *    workflow for every push, comment and review, the event is routed here and
 *    this worker decides whether it is worth a runner. GitHub still runs the
 *    work; Cloudflare is only the trigger.
 *
 * The second job is what makes the whole thing cheap. A workflow trigger cannot
 * say "ignore drafts, own comments, and edits"; a worker can, before a runner is
 * ever allocated. It also means one workflow file per repository instead of
 * five, and no per-event YAML to keep in sync.
 *
 * Optional by design: without KV bindings the worker still verifies signatures
 * and dispatches installs. Routing only turns on when the bindings exist, so a
 * plain deployment keeps working.
 */

import { DeliveryGuard } from "./delivery-guard.js"
import { TokenCache } from "./token-cache.js"
import { triage } from "./triage.js"

export { DeliveryGuard, TokenCache }

const encoder = new TextEncoder()

/** Wrap PKCS#1 RSAPrivateKey DER bytes inside a PKCS#8 PrivateKeyInfo envelope. */
function wrapPkcs1InPkcs8(pkcs1) {
  const der = new Uint8Array(pkcs1)
  // AlgorithmIdentifier: SEQUENCE { OID 1.2.840.113549.1.1.1 (rsaEncryption), NULL }
  const algId = new Uint8Array([0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00])
  const version = new Uint8Array([0x02, 0x01, 0x00])

  const encodeLength = (len) => {
    if (len < 0x80) return [len]
    const bytes = []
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

/** Strip the PEM armour and decode the DER body, wrapping PKCS#1 into PKCS#8 for WebCrypto. */
function pemToBytes(pem) {
  const normalized = pem.replace(/\\n/g, "\n")
  const isPkcs1 = /-----BEGIN RSA PRIVATE KEY-----/.test(normalized)
  const body = normalized.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")
  const binary = atob(body)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return isPkcs1 ? wrapPkcs1InPkcs8(bytes.buffer) : bytes.buffer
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

// ---------------------------------------------------------------- decisions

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
export function shouldInstall(event, payload) {
  if (event === "installation") return !["deleted", "suspend"].includes(payload?.action)
  if (event === "installation_repositories") return payload?.action !== "removed"
  if (event === "repository") return true
  // A push only repairs an install that went missing, and a push cannot tell
  // that from the payload. Installing on every push would rewrite the workflows
  // every commit the bot makes, which is the loop this exists to stop. The
  // repair is the `Schedule`-free path: create the repository again, or grant it
  // to the app, and `repository` / `installation_repositories` fire instead.
  if (event === "push") return false
  return false
}

/** Events that only make sense when they describe a repository lifecycle change. */
export function repositoryActionWorthInstalling(action) {
  return ["created", "publicized", "renamed", "transferred", "edited"].includes(action)
}

/** Where the bot acts, and under which payload `action` it has nothing to do. */
const IGNORED_ACTIONS = {
  issue_comment: ["deleted", "edited"],
  pull_request_review_comment: ["deleted"],
  pull_request_review: ["dismissed"],
  // Only two actions are requests: `opened` (read it and implement — the
  // Copilot flow) and `assigned` (a person handed it over). Everything else is
  // bookkeeping. This list has to be exhaustive in the negative: GitHub sends
  // `opened` with two or three additional deliveries — `assigned`,
  // `status_changed` — for the same issue, and each one started its own run and
  // its own branch before this was narrowed.
  issues: ["closed", "labeled", "unlabeled", "edited", "status_changed", "reopened", "transferred", "typed", "untyped", "milestoned", "demilestoned"],
  pull_request: ["closed", "labeled", "unlabeled", "assigned", "edited", "review_requested"],
}

/**
 * Should this event become a run?
 *
 * The point of doing this here rather than in the workflow `if:` is cost: a
 * skipped job still reads the event, and a complex predicate in YAML is hard to
 * test. Here it is a function with tests, and a "no" returns 204 without ever
 * touching GitHub Actions.
 */
export function routingDecision(event, payload, options = {}) {
  const env_slug = options.appSlug
  const action = payload?.action ?? ""
  const repo = payload?.repository

  // Work on a side branch is not worth a runner until it becomes a pull request
  // or reaches the default branch. This is the single biggest saving: a busy
  // branch would otherwise start a run per push.
  if (event === "push") {
    if (payload?.deleted) return { run: false, reason: "branch deleted" }
    const branch = payload?.ref?.replace("refs/heads/", "")
    const isDefault = branch && repo?.default_branch && branch === repo.default_branch
    const isTag = String(payload?.ref ?? "").startsWith("refs/tags/")
    if (!isDefault && !isTag) return { run: false, reason: `push to ${branch}, not the default branch` }
    return { run: true, event: "push" }
  }

  if (event === "pull_request") {
    // A draft is not a reason to skip on its own: a pull request the bot opened
    // is a draft *by design*, and `ready_for_review` is the moment a person says
    // it is worth reading. Skipping the draft skips the transition that matters.
    // A plain `opened` of a draft is still skipped — nothing has been written
    // there yet — and the CLI enforces that distinction with `review.draft`.
    const draft = payload?.pull_request?.draft === true
    const becameReady = action === "ready_for_review" || action === "synchronize"
    if (draft && !becameReady) return { run: false, reason: "draft" }
    if (repo?.default_branch && payload?.pull_request?.base?.ref !== repo.default_branch) {
      return { run: false, reason: "pull request does not target the default branch" }
    }
    if (IGNORED_ACTIONS.pull_request.includes(action)) return { run: false, reason: action }
    return { run: true, event: "pull_request" }
  }

  if (event === "issue_comment") {
    if (IGNORED_ACTIONS.issue_comment.includes(action)) return { run: false, reason: action }
    // The bot answering itself is the classic runaway: one reply, one answer,
    // one reply. A comment from any bot is never a request.
    if (payload?.comment?.user?.type === "Bot") return { run: false, reason: "bot's own comment" }
    const body = String(payload?.comment?.body ?? "")
    if (!mentionsBot(body)) return { run: false, reason: "no mention or command" }
    return { run: true, event: "issue_comment" }
  }

  if (event === "pull_request_review_comment") {
    if (IGNORED_ACTIONS.pull_request_review_comment.includes(action)) return { run: false, reason: action }
    if (payload?.comment?.user?.type === "Bot") return { run: false, reason: "bot's own comment" }
    if (!mentionsBot(String(payload?.comment?.body ?? ""))) return { run: false, reason: "no mention or command" }
    return { run: true, event: "pull_request_review_comment" }
  }

  if (event === "issues") {
    if (IGNORED_ACTIONS.issues.includes(action)) return { run: false, reason: action }
    if (action === "opened") return { run: true, event: "issues", intent: "implement" }
    if (action === "assigned" && assigneeIsBot(payload?.assignee?.login, env_slug)) return { run: true, event: "issues", intent: "implement" }
    if (action === "assigned") return { run: false, reason: "assigned to someone else" }
    return { run: false, reason: action }
  }

  if (event === "workflow_run") {
    if (payload?.workflow_run?.conclusion !== "failure") return { run: false, reason: "run succeeded" }
    // The bot's own workflow failing must not trigger itself: one bad config
    // would otherwise loop until the rate limit stops it.
    // Every workflow the bot dispatches runs through this one, so its name is
    // the same for all of them. A failure here is a bug in the bot, and
    // replying with another run of the same broken workflow is a loop.
    if (["opencode", "install"].includes(String(payload?.workflow_run?.name ?? "").toLowerCase())) {
      return { run: false, reason: "the bot's own workflow" }
    }
    return { run: true, event: "workflow_run" }
  }

  if (event === "pull_request_review") {
    if (IGNORED_ACTIONS.pull_request_review.includes(action)) return { run: false, reason: action }
    if (payload?.review?.user?.type === "Bot") return { run: false, reason: "bot's own review" }
    if (!mentionsBot(String(payload?.review?.body ?? ""))) return { run: false, reason: "no mention" }
    return { run: true, event: "pull_request_review" }
  }

  return { run: false, reason: `event ${event} is not handled` }
}

/**
 * Is this assignee the bot itself?
 *
 * The app's login is `${slug}[bot]`, not `github-actions[bot]` — that is the
 * token's identity, and matching it would make every assignment look like the
 * bot's own.
 */
export function assigneeIsBot(login, appSlug) {
  const value = String(login ?? "").toLowerCase()
  if (!value) return false
  const slug = String(appSlug ?? "opencode-actions-bot-new").toLowerCase()
  return value === `${slug}[bot]` || value === slug
}

/** A `/command` or an `@mention`, the two ways a person addresses the bot. */
export function mentionsBot(body) {
  if (!body) return false
  // Code blocks are not requests: a review comment quoting the docs is not a
  // command, and neither is an example in a bug report.
  const clean = body.replace(/```[\s\S]*?```/g, "")
  if (/(^|\s)\/(bot|oc)\b/i.test(clean)) return true
  if (/(^|\s)@[a-z0-9-]*(bot|opencode)/i.test(clean)) return true
  // A bare `/` is how anyone starts: it is the first thing typed, and the CLI
  // answers it with the command list. Filtering it here made the bot silent to
  // the one input everybody tries first -- identical to the bot being down.
  // Narrow on purpose: the whole comment has to be the slash, so prose that
  // happens to contain one does not start a run.
  if (clean.trim() === "/") return true
  return false
}

// ---------------------------------------------------------------- GitHub I/O

async function github(path, jwt, options = {}) {
  return fetch(`https://api.github.com${path}`, {
    ...options,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${jwt}`,
      "user-agent": "opencode-actions-webhook",
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...options.headers,
    },
  })
}

/**
 * Ask a workflow to run.
 *
 * The token comes from the installation that covers the target repository, not
 * from the installation in the payload: an owner may have several installations
 * and the one triggered here might not include the repository to dispatch to.
 */
/**
 * Mint an installation token for the repository the event is about.
 *
 * One token serves a delivery: the acknowledgement and the dispatch both use it,
 * so a single event costs two GitHub calls instead of four.
 */
async function installationToken(env, repo) {
  const cached = await cacheToken(env, repo, "get")
  if (cached?.token) return { token: cached.token, cached: true }

  const jwt = await appJwt(env.APP_ID, env.APP_PRIVATE_KEY)
  const installation = await github(`/repos/${repo}/installation`, jwt)
  if (!installation.ok) return { error: `no installation covers ${repo}`, status: installation.status }

  const { id } = await installation.json()
  const token = await github(`/app/installations/${id}/access_tokens`, jwt, { method: "POST" })
  if (!token.ok) return { error: "could not mint an installation token", status: token.status }

  const body = await token.json()
  // GitHub returns the expiry; storing it means the cached entry drops itself
  // instead of relying on a TTL that could disagree with the token.
  await cacheToken(env, repo, "put", { token: body.token, expires: expiryFrom(body.expires_at) })
  return { token: body.token }
}

/** Epoch ms from GitHub's ISO timestamp, or an hour out when it is absent. */
function expiryFrom(value) {
  const parsed = value ? Date.parse(value) : NaN
  return Number.isFinite(parsed) ? parsed : Date.now() + 55 * 60 * 1000
}

/**
 * Read or write the token cache.
 *
 * Optional, like the delivery guard: without the binding every call mints a
 * token, which works and is slower. A cache that cannot be reached must never
 * fail a delivery.
 */
async function cacheToken(env, repo, action, params = {}) {
  if (!env.TOKEN_CACHE) return null
  try {
    const stub = env.TOKEN_CACHE.get(env.TOKEN_CACHE.idFromName("tokens"))
    const query = new URLSearchParams({ repo, ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) })
    const response = await stub.fetch(`https://cache/${action}?${query}`)
    return await response.json()
  } catch (error) {
    console.error(`token cache unavailable: ${error.message}`)
    return null
  }
}

export async function dispatch(env, repo, eventType, payload) {
  let minted = await installationToken(env, repo)
  if (minted.error) return { ok: false, status: minted.status, error: minted.error }

  let response = await github(`/repos/${repo}/dispatches`, minted.token, {
    method: "POST",
    body: JSON.stringify({ event_type: eventType, client_payload: payload }),
  })
  // If a cached installation token was revoked/invalidated before expiry, drop it
  // and mint a fresh one once instead of failing deliveries for up to 55 minutes.
  if (response.status === 401 && minted.cached) {
    await cacheToken(env, repo, "drop")
    minted = await installationToken(env, repo)
    if (minted.error) return { ok: false, status: minted.status, error: minted.error }
    response = await github(`/repos/${repo}/dispatches`, minted.token, {
      method: "POST",
      body: JSON.stringify({ event_type: eventType, client_payload: payload }),
    })
  }
  return { ok: response.ok, status: response.status, error: response.ok ? undefined : await response.text() }
}

/**
 * React to the comment that asked, before the run starts.
 *
 * An agent run takes minutes, and a comment with no acknowledgement is
 * indistinguishable from one nobody read. `eyes` is Copilot's own gesture: it
 * says "seen, working" and it costs one call, placed here because this is the
 * first place that knows the event will become a run.
 *
 * The subject is the triggering comment when there is one, and the issue or pull
 * request body otherwise: reacting to the issue body would show the reaction on
 * every comment, which says nothing about this one.
 */
export async function acknowledge(env, repo, payload, event) {
  // Reactions attach to comments, not to reviews: GitHub has no endpoint for a
  // review's own reaction, so a review-body mention gets its acknowledgement
  // from the run's reply instead.
  const comment = payload?.comment
  if (!comment?.id) return { acknowledged: false }
  const isReviewComment = event === "pull_request_review_comment" || (Boolean(payload?.pull_request) && !payload?.issue)
  const subject = isReviewComment
    ? `/repos/${repo}/pulls/comments/${comment.id}/reactions`
    : `/repos/${repo}/issues/comments/${comment.id}/reactions`

  let minted = await installationToken(env, repo)
  if (minted.error) return { acknowledged: false, error: minted.error }

  let response = await github(subject, minted.token, {
    method: "POST",
    body: JSON.stringify({ content: "eyes" }),
    headers: { accept: "application/vnd.github+json" },
  })
  if (response.status === 401 && minted.cached) {
    await cacheToken(env, repo, "drop")
    minted = await installationToken(env, repo)
    if (minted.error) return { acknowledged: false, error: minted.error }
    response = await github(subject, minted.token, {
      method: "POST",
      body: JSON.stringify({ content: "eyes" }),
      headers: { accept: "application/vnd.github+json" },
    })
  }
  // A reaction that fails is not worth failing the delivery: the run still works,
  // and GitHub repeats the call when the same reaction is added twice anyway.
  return { acknowledged: response.ok, status: response.status }
}

/**
 * Hand the raw event to the workflow as a client payload.
 *
 * `client_payload` is capped at 64 KB, and GitHub's own payloads are usually
 * small, but a large diff or a long body can exceed it. The fields the bot reads
 * are kept and the rest is dropped rather than failing the delivery.
 */
export function trimPayload(event, payload) {
  const keep = {
    action: payload.action,
    number: payload.number,
    notification_setting: payload.notification_setting,
    repository: payload.repository && {
      name: payload.repository.name,
      full_name: payload.repository.full_name,
      default_branch: payload.repository.default_branch,
      owner: payload.repository.owner && { login: payload.repository.owner.login },
    },
    // The assignee is what makes an `issues: assigned` delivery a request. It is
    // read by the worker's routing and re-checked by the CLI, so it has to travel.
    assignee: payload.assignee && { login: payload.assignee.login, type: payload.assignee.type },
    issue: payload.issue && {
      number: payload.issue.number,
      title: payload.issue.title,
      body: String(payload.issue.body ?? "").slice(0, 8000),
      state: payload.issue.state,
      user: payload.issue.user && { login: payload.issue.user.login, type: payload.issue.user.type },
      pull_request: payload.issue.pull_request ? {} : undefined,
      labels: (payload.issue.labels ?? []).map((label) => ({ name: label.name ?? label })),
    },
    pull_request: payload.pull_request && {
      number: payload.pull_request.number,
      title: payload.pull_request.title,
      body: String(payload.pull_request.body ?? "").slice(0, 8000),
      draft: payload.pull_request.draft,
      state: payload.pull_request.state,
      merged: payload.pull_request.merged,
      user: payload.pull_request.user && { login: payload.pull_request.user.login, type: payload.pull_request.user.type },
      base: { ref: payload.pull_request.base?.ref },
      head: {
        ref: payload.pull_request.head?.ref,
        sha: payload.pull_request.head?.sha,
        repo: payload.pull_request.head?.repo && { full_name: payload.pull_request.head.repo.full_name },
      },
    },
    comment: payload.comment && {
      id: payload.comment.id,
      body: String(payload.comment.body ?? "").slice(0, 8000),
      path: payload.comment.path,
      line: payload.comment.line,
      original_line: payload.comment.original_line,
      diff_hunk: payload.comment.diff_hunk,
      in_reply_to_id: payload.comment.in_reply_to_id,
      user: payload.comment.user && { login: payload.comment.user.login, type: payload.comment.user.type },
    },
    review: payload.review && {
      id: payload.review.id,
      body: String(payload.review.body ?? "").slice(0, 8000),
      state: payload.review.state,
      user: payload.review.user && { login: payload.review.user.login, type: payload.review.user.type },
    },
    workflow_run: payload.workflow_run && {
      id: payload.workflow_run.id,
      name: payload.workflow_run.name,
      conclusion: payload.workflow_run.conclusion,
      head_branch: payload.workflow_run.head_branch,
      head_sha: payload.workflow_run.head_sha,
      html_url: payload.workflow_run.html_url,
      pull_requests: (payload.workflow_run.pull_requests ?? []).map((pr) => ({ number: pr.number })),
    },
    ref: payload.ref,
    before: payload.before,
    after: payload.after,
    deleted: payload.deleted,
    commits: (payload.commits ?? []).slice(-20).map((commit) => ({
      id: commit.id,
      message: String(commit.message ?? "").slice(0, 1000),
      url: commit.url,
      author: commit.author && { name: commit.author.name },
    })),
    pusher: payload.pusher && { name: payload.pusher.name },
  }

  // `undefined` keys are dropped by JSON.stringify, so the shape stays small.
  return JSON.parse(JSON.stringify({ event, payload: keep }))
}

// ---------------------------------------------------------------- handler

/**
 * Claim a delivery, so a retry never becomes a second run.
 *
 * The guard is optional on purpose: a deployment without the Durable Object
 * binding keeps working, it simply cannot tell a retry from a new event. Failing
 * the whole webhook because a binding is missing would turn a missing
 * optimisation into an outage.
 */
async function claimDelivery(env, delivery, kind) {
  if (!env.DELIVERY_GUARD || !delivery) return { claimed: true, guarded: false }
  try {
    const id = env.DELIVERY_GUARD.idFromName("global")
    const stub = env.DELIVERY_GUARD.get(id)
    const response = await stub.fetch(`https://guard/claim?id=${encodeURIComponent(delivery)}&kind=${encodeURIComponent(kind)}`)
    const body = await response.json()
    return { claimed: Boolean(body.claim), guarded: true, reason: body.reason }
  } catch (error) {
    // A guard that cannot be reached must not block deliveries.
    console.error(`delivery guard unavailable: ${error.message}`)
    return { claimed: true, guarded: false }
  }
}

/**
 * Forget a delivery whose dispatch failed.
 *
 * Without this, a 502 would poison the id: GitHub retries, the guard says
 * "duplicate", and the retry that was supposed to recover is dropped.
 */
async function releaseDelivery(env, delivery) {
  if (!env.DELIVERY_GUARD || !delivery) return
  try {
    const stub = env.DELIVERY_GUARD.get(env.DELIVERY_GUARD.idFromName("global"))
    await stub.fetch(`https://guard/release?id=${encodeURIComponent(delivery)}`)
  } catch {
    /* the record expires on its own */
  }
}

export default {
  async fetch(request, env) {
    // Health, for the deploy's smoke test and for anyone watching. It answers
    // before the method check so a monitor can use a plain GET.
    if (request.method === "GET" && new URL(request.url).pathname === "/health") {
      return Response.json({
        ok: true,
        // Which optional pieces are wired. A deploy that silently lost a binding
        // still answers webhooks, it just does more work per event, and this is
        // the one place that difference is visible.
        features: {
          dedupe: Boolean(env.DELIVERY_GUARD),
          tokenCache: Boolean(env.TOKEN_CACHE),
          routing: true,
          classify: Boolean(env.AI) && env.AI_CLASSIFY !== "off",
        },
      })
    }

    if (request.method !== "POST") return new Response("method not allowed", { status: 405 })

    const body = await request.text()
    const valid = await verifySignature(env.WEBHOOK_SECRET, body, request.headers.get("x-hub-signature-256"))
    // A wrong signature is a 401 and nothing else happens: the body is never
    // parsed before it is trusted.
    if (!valid) return new Response("invalid signature", { status: 401 })

    const event = request.headers.get("x-github-event") ?? ""
    const delivery = request.headers.get("x-github-delivery") ?? ""

    let payload = {}
    try {
      payload = JSON.parse(body)
    } catch {
      return new Response("invalid json", { status: 400 })
    }

    const repo = payload.repository?.full_name ?? env.TARGET_REPO

    // A redelivery is the same event, not a new one. Claiming happens after the
    // signature check, so an unauthenticated request cannot burn an id.
    const claim = await claimDelivery(env, delivery, event)
    if (!claim.claimed) {
      return new Response(null, { status: 204, headers: { "x-opencode-skip": claim.reason ?? "duplicate" } })
    }

    // 1. A repository needs the bot installed.
    if (shouldInstall(event, payload)) {
      if (event === "repository" && !repositoryActionWorthInstalling(payload.action)) {
        return new Response(null, { status: 204 })
      }
      try {
        // The dispatch goes to the bot's own repository, which is the only one
        // that has the Install workflow. For a single repository (`repository` or
        // a 1-repo `installation_repositories`), pass its name so only that one
        // is installed; for account-wide `installation` or multi-repo grants,
        // omit `.repository.name` so the installer scans the whole installation.
        const target = env.TARGET_REPO ?? repo
        const added =
          event === "installation_repositories"
            ? payload.repositories_added
            : event === "installation"
              ? payload.repositories
              : null
        const singleRepo = payload.repository
          ? { name: payload.repository.name, full_name: payload.repository.full_name }
          : Array.isArray(added) && added.length === 1
            ? { name: added[0].name, full_name: added[0].full_name }
            : null
        // `sync-workflows` when the template changed and every repository has to
        // catch up; `install-requested` when a repository just appeared.
        const kind = payload?.action === "sync" ? "sync-workflows" : "install-requested"
        const result = await dispatch(env, target, kind, {
          reason: `${event}:${payload.action ?? "n/a"}`,
          ...(singleRepo ? { repository: singleRepo } : {}),
        })
        if (!result.ok) {
          console.error(`install dispatch failed: ${result.error}`)
          await releaseDelivery(env, delivery)
          return Response.json({ ok: false, event, error: result.error }, { status: 502 })
        }
        return Response.json({ ok: true, dispatched: kind, repository: singleRepo?.full_name ?? "installation" }, { status: 202 })
      } catch (error) {
        console.error(`install dispatch error: ${error.message}`)
        await releaseDelivery(env, delivery)
        return Response.json({ ok: false, event, error: error.message }, { status: 500 })
      }
    }

    // 2. An event the bot acts on. The decision happens here, before a runner.
    const decision = routingDecision(event, payload, { appSlug: env.APP_SLUG })
    if (!decision.run) return new Response(null, { status: 204, headers: { "x-opencode-skip": decision.reason ?? "" } })

    // 2a. Say "seen" before anything slow happens. The reaction is the only
    // feedback a person gets while a run takes minutes, and placing it here means
    // it arrives even when the dispatch below is slow or fails.
    const ack = await acknowledge(env, repo, payload, event)

    // 2b. Say what the event wants, here, so the runner does not have to decide.
    // Rules answer most comments; a small model answers the rest. `null` means
    // the CLI decides, which is the behaviour before this existed.
    const intent = await triage(env, event, payload, { useModel: env.AI_CLASSIFY !== "off" })
    const traceKey = delivery || crypto.randomUUID()

    try {
      const trimmed = trimPayload(event, payload)
      trimmed.payload.traceKey = traceKey
      const result = await dispatch(env, repo, "bot-event", {
        ...trimmed,
        delivery,
        traceKey,
        intent: intent ?? undefined,
      })
      if (!result.ok) {
        console.error(`event dispatch failed: ${result.error}`)
        await releaseDelivery(env, delivery)
        return Response.json({ ok: false, event, error: result.error }, { status: 502 })
      }
      return Response.json(
        {
          ok: true,
          dispatched: "bot-event",
          event: decision.event,
          repository: repo,
          acknowledged: ack.acknowledged,
          intent: intent?.intent ?? "decided-by-runner",
          reason: intent?.reason,
        },
        { status: 202 },
      )
    } catch (error) {
      console.error(`event dispatch error: ${error.message}`)
      await releaseDelivery(env, delivery)
      return Response.json({ ok: false, event, error: error.message }, { status: 500 })
    }
  },
}
