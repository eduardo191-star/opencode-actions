# Cloudflare resources available on this account

Verified with `curl_cffi` against `api.cloudflare.com/client/v4` on 2026-11-29.
The account is **Free**, with one paid subscription (`r2_paid`).

| Resource | Status | What it is for here |
|---|---|---|
| Workers | in use (1 script) | the webhook broker |
| Durable Objects (SQLite) | in use (2 classes) | delivery dedupe, token cache |
| Workers AI | **works on free tier** | intent classification |
| Queues | **creatable** | dispatch retries when GitHub is unavailable |
| D1 | creatable | not used; Durable Object SQLite is enough |
| R2 | in use (1 bucket) | not needed by the bot |
| KV | creatable | not used; no eventual consistency wanted |
| Workflows | creatable | not needed; GitHub Actions does the work |
| Vectorize, Hyperdrive, Turnstile, Logpush | creatable | not applicable |

Not available: `load_balancers`, `gateway`, `access`, `pipelines`,
`email_routing` (403 / not enabled), Browser Rendering (no route).

## What each one buys

**Workers AI** — the triage decision. A comment or an issue is classified as
`implement`, `triage` or `answer` before a runner is allocated, so a question
never needs a checkout. `@cf/meta/llama-3.1-8b-instruct` answers in about a
second; a classification costs a few dozen neurons against the 10,000/day free
allowance.

**Queues** — dispatch that survives GitHub being unavailable. A 5xx from the
dispatch API currently makes the webhook return 502 and trusts GitHub's own
retry, which also replays the acknowledgement. A queue retries the dispatch
alone, with backoff, and nothing else is repeated.

**Durable Objects** — the only correct home for the two pieces of state the
worker has: which deliveries were already handled (KV is eventually consistent
and capped at 1,000 writes a day), and the installation tokens (an SQLite row
per repository with GitHub's own expiry).

**D1 / Workflows / KV / R2** — nothing here needs them. D1 would duplicate what
a Durable Object already stores; Workflows would duplicate GitHub Actions, which
is where the work has to run.
