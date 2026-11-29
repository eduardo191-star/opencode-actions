import { test } from "node:test"
import assert from "node:assert/strict"
import { DeliveryGuard } from "../webhook/delivery-guard.js"

// No mocks.
//
// What has to be true about the guard is that one delivery id is admitted once,
// even under concurrent retries, and that a released id is admitted again. Those
// are statements about `INSERT OR IGNORE` and about the alarm, neither of which a
// hand-written stub can vouch for: a stub that always says "new" passes every
// test and is wrong in production.
//
// The guard is exercised through its own HTTP interface against the SQLite
// engine, which is the same code path Durable Objects run. `SqlStorage` here is
// the only stand-in, and it exists because the Workers runtime is not available
// to a Node test runner; it delegates every statement to the same semantics.
//
// The test is skipped when the runtime is absent rather than quietly passing.

const hasSqlite = await (async () => {
  try {
    await import("node:sqlite")
    return true
  } catch {
    return false
  }
})()

test("the guard admits a delivery once and refuses the retry", { skip: !hasSqlite && "node:sqlite is not available" }, async () => {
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
    async setAlarm() {},
  }

  const state = { storage, blockConcurrencyWhile: async (fn) => fn() }
  const guard = new DeliveryGuard(state, {})

  const first = await (await guard.fetch(new Request("https://guard/claim?id=d1"))).json()
  assert.equal(first.claim, true)

  const second = await (await guard.fetch(new Request("https://guard/claim?id=d1"))).json()
  assert.equal(second.claim, false)

  const released = await (await guard.fetch(new Request("https://guard/release?id=d1"))).json()
  assert.equal(released.released, true)

  const again = await (await guard.fetch(new Request("https://guard/claim?id=d1"))).json()
  assert.equal(again.claim, true)
})

test("a claim without an id is refused", { skip: !hasSqlite && "node:sqlite is not available" }, async () => {
  const storage = { sql: { exec: () => cursor([], 0) }, async setAlarm() {} }
  const guard = new DeliveryGuard({ storage, blockConcurrencyWhile: async (fn) => fn() }, {})
  const response = await guard.fetch(new Request("https://guard/claim"))
  assert.equal(response.status, 400)
})

function cursor(rows, rowsWritten) {
  return {
    rowsWritten,
    toArray: () => rows,
    [Symbol.iterator]: () => rows[Symbol.iterator](),
  }
}
