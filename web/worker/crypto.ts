/**
 * Sealing and signing, with no dependencies.
 *
 * Two different needs, deliberately kept apart:
 *
 *   - a **cookie** does not hold the access token. It holds a random session id,
 *     which is worthless without the row it points at. So the cookie needs to be
 *     authentic but not encrypted: an HMAC over `id.expiry` stops a forged one.
 *   - the **access token** is stored in the database and has to be readable by
 *     the Worker and nobody else, so it is encrypted with a key derived from the
 *     same secret. A database dump without `SESSION_SECRET` yields nothing.
 *
 * AES-GCM rather than AES-CBC because it authenticates: a modified ciphertext
 * fails to decrypt instead of producing a different token.
 */

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/**
 * UTF-8 bytes as a view WebCrypto accepts.
 *
 * TypeScript's `Uint8Array` is generic over its buffer, and `encode` returns the
 * `ArrayBufferLike` variant, which may be a `SharedArrayBuffer` — not what
 * `importKey` takes. Copying into a fresh buffer is a few bytes and removes the
 * question.
 */
function encode(text: string): Uint8Array<ArrayBuffer> {
  const bytes = encoder.encode(text)
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength))
  copy.set(bytes)
  return copy
}

/** Derive two independent keys from one secret, so signing and sealing never share a key. */
async function derive(secret: string, purpose: string): Promise<ArrayBuffer> {
  const base = await crypto.subtle.importKey("raw", encode(secret), "HKDF", false, ["deriveBits"])
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode("opencode-actions-web"),
      info: encoder.encode(purpose),
    },
    base,
    256,
  )
  return bits
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/")
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4))
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** A URL-safe random id. 32 bytes is enough that guessing is not a strategy. */
export function randomId(bytes = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(new ArrayBuffer(bytes))))
}

/**
 * Sign a value the Worker issued, and verify it later.
 *
 * The timestamp is inside the signature, so the expiry cannot be moved: a client
 * that keeps an old cookie keeps its old expiry too.
 */
export async function sign(secret: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", await derive(secret, "cookie"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const mac = await crypto.subtle.sign("HMAC", key, encode(value))
  return `${value}.${toBase64Url(new Uint8Array(mac))}`
}

export async function verifySignature(secret: string, signed: string): Promise<string | null> {
  const index = signed.lastIndexOf(".")
  if (index <= 0) return null
  const value = signed.slice(0, index)
  const expected = await sign(secret, value)
  // Constant time matters even here: this is compared on every request.
  const a = encoder.encode(expected)
  const b = encoder.encode(signed)
  if (a.length !== b.length) return null
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a[i]! ^ b[i]!
  return diff === 0 ? value : null
}

/**
 * Seal a small string (the access token) for storage.
 *
 * The IV is prepended to the ciphertext so a row is self-contained: rotating the
 * key rewrites rows rather than breaking them, and nothing else needs to be kept
 * alongside.
 */
export async function seal(secret: string, plaintext: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", await derive(secret, "seal"), "AES-GCM", false, ["encrypt"])
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)))
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encode(plaintext))
  const combined = new Uint8Array(new ArrayBuffer(iv.length + cipher.byteLength))
  combined.set(iv)
  combined.set(new Uint8Array(cipher), iv.length)
  return toBase64Url(combined)
}

export async function unseal(secret: string, sealed: string): Promise<string | null> {
  try {
    const combined = fromBase64Url(sealed)
    const iv = combined.slice(0, 12)
    const cipher = combined.slice(12)
    const key = await crypto.subtle.importKey("raw", await derive(secret, "seal"), "AES-GCM", false, ["decrypt"])
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipher)
    return decoder.decode(plain)
  } catch {
    // A wrong key, a truncated value and a tampered one look the same here, and
    // they mean the same thing: sign in again.
    return null
  }
}

/** Compare two secrets without leaking where they differ, for the ingest endpoint. */
export function constantTimeEqual(a: string, b: string): boolean {
  const x = encoder.encode(a)
  const y = encoder.encode(b)
  if (x.length !== y.length) return false
  let diff = 0
  for (let i = 0; i < x.length; i += 1) diff |= x[i]! ^ y[i]!
  return diff === 0
}
