/**
 * Delivery deduplication.
 *
 * GitHub retries a delivery when the first attempt fails or times out, and it
 * can be redelivered by hand from the app's settings page. Each retry carries
 * the same `X-GitHub-Delivery`, so without a record of what was already handled
 * a retry becomes a second run: a second review comment on the pull request, a
 * second install, two runners for one event.
 *
 * A Durable Object is the right home for that record. It is addressed by id, so
 * one instance owns one delivery id, and SQLite gives atomic "insert if new"
 * semantics that KV cannot: KV writes are eventually consistent and capped at
 * 1,000 a day on the free plan, which a busy repository would reach.
 *
 * The record is deleted by an alarm after a day. GitHub stops retrying well
 * before that, and keeping the table small means the lookup stays an index hit
 * rather than a scan.
 */

const RETENTION_MS = 24 * 60 * 60 * 1000

export class DeliveryGuard {
  constructor(state, env) {
    this.state = state
    this.env = env
    this.storage = state.storage

    // The table has to exist before any request is served, and a failed schema
    // creation must fail loudly rather than answer "not a duplicate" forever.
    this.state.blockConcurrencyWhile(async () => {
      await this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        seen_at INTEGER NOT NULL
      )`)
    })
  }

  async fetch(request) {
    const url = new URL(request.url)
    const delivery = url.searchParams.get("id") ?? ""

    if (url.pathname === "/claim") {
      const kind = url.searchParams.get("kind") ?? "event"
      if (!delivery) return Response.json({ claim: false, reason: "no delivery id" }, { status: 400 })

      // One row per delivery id. `INSERT OR IGNORE` makes "first time seen" a
      // single atomic statement, so two concurrent retries cannot both win.
      const cursor = await this.storage.sql.exec(
        "INSERT OR IGNORE INTO deliveries (id, kind, seen_at) VALUES (?, ?, ?)",
        delivery,
        kind,
        Date.now(),
      )

      const claimed = (cursor?.rowsWritten ?? 0) > 0
      if (!claimed) return Response.json({ claim: false, reason: "duplicate delivery" })

      await this.storage.setAlarm(Date.now() + RETENTION_MS)
      return Response.json({ claim: true })
    }

    if (url.pathname === "/release") {
      // The dispatch failed, so the delivery must not be remembered: GitHub will
      // retry, and the retry has to be allowed through.
      if (delivery) await this.storage.sql.exec("DELETE FROM deliveries WHERE id = ?", delivery)
      return Response.json({ released: true })
    }

    return new Response("not found", { status: 404 })
  }

  async alarm() {
    await this.storage.sql.exec("DELETE FROM deliveries WHERE seen_at < ?", Date.now() - RETENTION_MS)
  }
}
