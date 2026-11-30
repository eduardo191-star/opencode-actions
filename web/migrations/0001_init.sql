-- The dashboard's storage.
--
-- D1 and not KV: KV gives the free plan 1,000 writes a day, and one run of the
-- bot writes more than that once traces are recorded. D1 gives 100,000 writes a
-- day and SQL, so "every run of this repository this week" is a query and not a
-- list scan.

-- A person, as GitHub identifies them. One row per login.
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  -- GitHub's numeric id, which never changes when a login is renamed.
  github_id     INTEGER NOT NULL UNIQUE,
  login         TEXT    NOT NULL,
  name          TEXT,
  avatar_url    TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  last_seen_at  TEXT
);

-- A signed-in browser.
--
-- The access token is stored encrypted, not in the cookie: a cookie is readable
-- by anything with the key, and this one carries the authority to write to every
-- repository the app is installed on. The cookie holds an opaque id, and the
-- row holds the token sealed with SESSION_SECRET.
CREATE TABLE IF NOT EXISTS sessions (
  id             TEXT PRIMARY KEY,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  access_token   TEXT NOT NULL,
  -- OAuth scopes, as a space-separated string, comma-free.
  scope          TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at     TEXT NOT NULL,
  -- Rotated on every refresh so a stolen cookie stops working.
  refreshed_at   TEXT
);

CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);

-- One run of the bot, as the dashboard sees it.
--
-- `github_run_id` is what links it to the Actions API, which remains the source
-- of truth for status and logs. This table exists for the things GitHub does not
-- answer: which agent ran, which model answered, what it cost, and the trace.
CREATE TABLE IF NOT EXISTS runs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  repository      TEXT    NOT NULL,
  github_run_id   INTEGER,
  -- issue | pull_request | push | workflow_run | manual
  trigger         TEXT    NOT NULL,
  -- The issue or pull request number, when the trigger has one.
  thread_number   INTEGER,
  -- implement | review | autofix | commands | describe | issues
  task            TEXT,
  agent           TEXT,
  model           TEXT,
  reasoning       TEXT,
  status          TEXT NOT NULL DEFAULT 'queued',
  branch          TEXT,
  -- The message that started it, truncated: enough to recognise the run.
  request         TEXT,
  -- Where the trace is streamed, so the UI can subscribe before the run starts.
  trace_key       TEXT,
  started_at      TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at     TEXT,
  duration_ms     INTEGER,
  cost_usd        REAL,
  tokens_input    INTEGER,
  tokens_output   INTEGER,
  tokens_reasoning INTEGER,
  tokens_cache_read INTEGER,
  tokens_cache_write INTEGER,
  error           TEXT,
  -- The final answer, which is also what was posted as a comment.
  answer          TEXT
);

CREATE INDEX IF NOT EXISTS runs_repo      ON runs(repository, started_at DESC);
CREATE INDEX IF NOT EXISTS runs_status    ON runs(status);
-- Unique, not merely indexed: the trace ingest upserts with
-- `ON CONFLICT(trace_key)`, and SQLite refuses that clause unless a unique
-- constraint backs the column.
--
-- Not a *partial* unique index: SQLite requires a partial index's WHERE clause to
-- be repeated in the conflict target, and the upsert then fails with
-- "ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE constraint" — which
-- is what happened the first time this was written. A full unique index is enough
-- because SQLite treats NULLs as distinct, so many runs may have no key.
CREATE UNIQUE INDEX IF NOT EXISTS runs_trace ON runs(trace_key);
CREATE UNIQUE INDEX IF NOT EXISTS runs_github ON runs(github_run_id) WHERE github_run_id IS NOT NULL;

-- The trace: what the run did, in order.
--
-- Appended as it happens, one row per event, because the value of this table is
-- that it survives a run that dies halfway. Replacing a whole JSON blob on every
-- event would mean a killed run loses everything it had said.
--
-- `seq` orders events within a run; the runner's own step counter makes it
-- deterministic even when two events share a timestamp.
CREATE TABLE IF NOT EXISTS trace_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id      INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  -- reasoning | text | tool | tool_output | step | note | summary | error
  kind        TEXT    NOT NULL,
  -- Free-form per kind. A tool carries { name, input }, its output carries
  -- { text }, a step carries { reason, tokens, cost }.
  payload     TEXT    NOT NULL,
  at          TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS trace_run_seq ON trace_events(run_id, seq);
CREATE INDEX IF NOT EXISTS trace_run ON trace_events(run_id, id);

-- The edit history of the configuration file.
--
-- Every save keeps the previous body, so a bad change is revertible from the page
-- that made it rather than by remembering a commit sha.
CREATE TABLE IF NOT EXISTS config_revisions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  repository  TEXT    NOT NULL,
  path        TEXT    NOT NULL,
  body        TEXT    NOT NULL,
  -- The sha GitHub gave the commit, when the save was pushed.
  commit_sha  TEXT,
  author      TEXT,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS config_rev ON config_revisions(repository, path, created_at DESC);
