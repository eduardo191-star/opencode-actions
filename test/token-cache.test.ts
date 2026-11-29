import { test } from "node:test"
import assert from "node:assert/strict"
import { TokenCache } from "../webhook/token-cache.js"

// No mocks.
//
// The cache's one job is to answer with a token only while that token is still
// safe to send, and to forget it when it is not. A stub that always answers "hit"
// would pass every test and dispatch with an expired token in production, so the
// table is the real one — `node:sqlite` from the runtime the worker runs on.
//
// The test is skipped when that engine is absent rather than quietly passing.

const hasSqlite = await (async () => {
  try {
    await import("node:sqlite")
    return true
  } catch {
    return false
  }
})()

async function build() {
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(":memory:")

  const storage = {
    sql: {
      exec(query, ...params) {
        if (query.trim().toUpperCase().startsWith("SELECT")) {
          const rows = db.prepare(query).all(...params)
          return cursor(rows, 0)
        }
        const result = db.prepare(query).run(...params)
        return cursor([], Number(result.changes))
      },
    },
  }

  const state = { storage, blockConcurrencyWhile: async (fn) => fn() }
  return new TokenCache(state, {})
}

function cursor(rows, rowsWritten) {
  return {
    rowsWritten,
    toArray: () => rows,
    [Symbol.iterator]: () => rows[Symbol.iterator](),
  }
}

const skip = !hasSqlite && "node:sqlite is not available"

test("a token is empty before anything is stored", { skip }, async () => {
  const cache = await build()
  const body = await (await cache.fetch(new Request("https://cache/get?repo=o%2Fr"))).json()
  assert.equal(body.token, null)
})

test("a stored token comes back for its repository only", { skip }, async () => {
  const cache = await build()
  const expires = Date.now() + 55 * 60 * 1000
  await cache.fetch(new Request(`https://cache/put?repo=o%2Fr&token=abc&expires=${expires}`))

  const hit = await (await cache.fetch(new Request("https://cache/get?repo=o%2Fr"))).json()
  assert.equal(hit.token, "abc")

  const other = await (await cache.fetch(new Request("https://cache/get?repo=o%2Fother"))).json()
  assert.equal(other.token, null)
})

// A token that is about to expire must not be handed out: the dispatch it was
// meant for would fail, and the retry costs more than the mint it saved.
test("a token near its expiry is refused and removed", { skip }, async () => {
  const cache = await build()
  const expires = Date.now() + 60 * 1000
  await cache.fetch(new Request(`https://cache/put?repo=o%2Fr&token=short&expires=${expires}`))

  const body = await (await cache.fetch(new Request("https://cache/get?repo=o%2Fr"))).json()
  assert.equal(body.token, null)
})

test("a stored token is replaced, not duplicated", { skip }, async () => {
  const cache = await build()
  const expires = Date.now() + 55 * 60 * 1000
  await cache.fetch(new Request(`https://cache/put?repo=o%2Fr&token=first&expires=${expires}`))
  await cache.fetch(new Request(`https://cache/put?repo=o%2Fr&token=second&expires=${expires}`))

  const body = await (await cache.fetch(new Request("https://cache/get?repo=o%2Fr"))).json()
  assert.equal(body.token, "second")
})

// A rejected token means the installation changed; the next request has to mint.
test("dropping a token leaves nothing to serve", { skip }, async () => {
  const cache = await build()
  const expires = Date.now() + 55 * 60 * 1000
  await cache.fetch(new Request(`https://cache/put?repo=o%2Fr&token=abc&expires=${expires}`))
  await cache.fetch(new Request("https://cache/drop?repo=o%2Fr"))

  const body = await (await cache.fetch(new Request("https://cache/get?repo=o%2Fr"))).json()
  assert.equal(body.token, null)
})

test("a request without a repository is rejected", { skip }, async () => {
  const cache = await build()
  assert.equal((await cache.fetch(new Request("https://cache/get"))).status, 400)
})
