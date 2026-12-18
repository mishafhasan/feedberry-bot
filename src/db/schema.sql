-- FeedBerry schema, version 1 (ARCHITECTURE §6). No credential table: ADR-017.
-- Timestamps are epoch milliseconds. Schema version lives in PRAGMA user_version.

CREATE TABLE IF NOT EXISTS users (
  id          INTEGER PRIMARY KEY,
  tg_user_id  INTEGER NOT NULL UNIQUE,
  tz          TEXT NOT NULL DEFAULT 'UTC',
  locale      TEXT,
  created_at  INTEGER NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending',  -- pending|allowed|blocked; only 'allowed' opens the bot
  default_keywords TEXT                           -- ADR-020: comma list for every source without its own
);

CREATE TABLE IF NOT EXISTS chats (
  id                INTEGER PRIMARY KEY,
  owner_user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tg_chat_id        INTEGER NOT NULL,
  type              TEXT NOT NULL,               -- private|group|supergroup|channel
  title             TEXT,
  message_thread_id INTEGER,                     -- forum topic target
  can_post          INTEGER NOT NULL DEFAULT 0,
  verified_at       INTEGER,
  rights_json       TEXT,
  UNIQUE (tg_chat_id, message_thread_id)
);

-- SQLite treats NULLs as distinct in a UNIQUE constraint, so the row-per-topic promise
-- needs an expression index; without it a private chat could be stored many times.
CREATE UNIQUE INDEX IF NOT EXISTS chats_target ON chats (tg_chat_id, COALESCE(message_thread_id, 0));

CREATE TABLE IF NOT EXISTS sources (
  id                   INTEGER PRIMARY KEY,
  platform             TEXT NOT NULL,
  canonical_url        TEXT NOT NULL UNIQUE,
  external_id          TEXT,
  feed_url             TEXT,
  strategy             TEXT NOT NULL,
  interval_minutes     INTEGER,
  title                TEXT,
  avatar_url           TEXT,
  enabled              INTEGER NOT NULL DEFAULT 1,
  last_check_at        INTEGER,
  last_ok_at           INTEGER,
  last_error_code      TEXT,
  last_error_at        INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id           INTEGER PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_id    INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  chat_id      INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  deliver      INTEGER NOT NULL DEFAULT 1,
  next_slot_at INTEGER,
  created_at   INTEGER NOT NULL,
  -- video,short,post for a YouTube channel; NULL means every kind (rows from before the picker).
  content_types TEXT,
  -- ADR-020: comma-separated keywords/tags; NULL falls back to users.default_keywords.
  keywords TEXT,
  UNIQUE (source_id, chat_id)
);

CREATE TABLE IF NOT EXISTS posts (
  id            INTEGER PRIMARY KEY,
  source_id     INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  guid          TEXT NOT NULL,
  url           TEXT,
  published_at  INTEGER,
  kind          TEXT,
  payload_json  TEXT,
  first_seen_at INTEGER NOT NULL,
  -- The Instant View page delivery already published; the digest reuses it instead of republishing.
  telegraph_url TEXT,
  UNIQUE (source_id, guid)
);

CREATE TABLE IF NOT EXISTS deliveries (
  id         INTEGER PRIMARY KEY,
  -- NULL for Download mode (ADR-013): a single post link has no `posts` row.
  post_id    INTEGER REFERENCES posts(id) ON DELETE CASCADE,
  chat_id    INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  status     TEXT NOT NULL,                      -- pending|sent|failed|skipped
  parts      INTEGER,
  message_ids TEXT,
  attempts   INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  at         INTEGER NOT NULL,
  UNIQUE (post_id, chat_id)
);

CREATE TABLE IF NOT EXISTS jobs (
  id         INTEGER PRIMARY KEY,
  kind       TEXT NOT NULL,                      -- fetch_source|deliver_post|manual_check|cleanup
  target_id  INTEGER NOT NULL,
  priority   INTEGER NOT NULL,
  run_after  INTEGER NOT NULL,
  state      TEXT NOT NULL,                      -- queued|running|done|failed
  attempts   INTEGER NOT NULL DEFAULT 0,
  locked_at  INTEGER,
  last_error TEXT
);

-- One active job per target; done/failed rows accumulate freely.
CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_active ON jobs (kind, target_id)
  WHERE state IN ('queued', 'running');

CREATE INDEX IF NOT EXISTS jobs_runnable ON jobs (state, run_after);
CREATE INDEX IF NOT EXISTS subscriptions_due ON subscriptions (next_slot_at);
CREATE INDEX IF NOT EXISTS posts_source ON posts (source_id, published_at);

CREATE TABLE IF NOT EXISTS events (
  id        INTEGER PRIMARY KEY,
  at        INTEGER NOT NULL,
  level     TEXT NOT NULL,
  code      TEXT NOT NULL,
  source_id INTEGER,
  chat_id   INTEGER,
  detail    TEXT
);

CREATE INDEX IF NOT EXISTS events_at ON events (at);

-- ADR-029: one daily digest per destination chat. `window_end` is pinned by a run in progress so a
-- retry selects the same posts; `last_window_end` is where the previous digest stopped.
CREATE TABLE IF NOT EXISTS digests (
  id              INTEGER PRIMARY KEY,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_id         INTEGER NOT NULL UNIQUE REFERENCES chats(id) ON DELETE CASCADE,
  lang            TEXT NOT NULL DEFAULT 'en',   -- en|ta
  hour            INTEGER NOT NULL DEFAULT 8,   -- 0-23, wall clock in users.tz
  enabled         INTEGER NOT NULL DEFAULT 0,
  next_run_at     INTEGER,
  window_end      INTEGER,
  last_window_end INTEGER
);

-- The sources of a digest are subscriptions, so unsubscribing removes one by cascade (ADR-029).
CREATE TABLE IF NOT EXISTS digest_sources (
  digest_id       INTEGER NOT NULL REFERENCES digests(id) ON DELETE CASCADE,
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  PRIMARY KEY (digest_id, subscription_id)
);

-- One summary per (post, language): a retry or a second part never pays Gemini twice (ADR-029).
CREATE TABLE IF NOT EXISTS post_summaries (
  post_id       INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  lang          TEXT NOT NULL,
  json          TEXT NOT NULL,
  telegraph_url TEXT,
  at            INTEGER NOT NULL,
  PRIMARY KEY (post_id, lang)
);

CREATE INDEX IF NOT EXISTS digests_due ON digests (enabled, next_run_at);

-- ADR-033: the Gemini free tier's per-model caps, remembered across restarts. One row per rung
-- (ADR-038): the model id for the first key, `model#<index>` after it. `day` and `minute` are the
-- buckets the counts belong to, so a new bucket starts at 1.
CREATE TABLE IF NOT EXISTS gemini_quota (
  model         TEXT PRIMARY KEY,
  day           TEXT NOT NULL,
  day_count     INTEGER NOT NULL DEFAULT 0,
  minute        INTEGER NOT NULL,
  minute_count  INTEGER NOT NULL DEFAULT 0,
  blocked_until INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS gemini_requests (
  id INTEGER PRIMARY KEY,
  scope TEXT NOT NULL,
  at INTEGER NOT NULL,
  day TEXT NOT NULL,
  tokens INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS gemini_request_scope_time ON gemini_requests(scope, at);
CREATE INDEX IF NOT EXISTS gemini_request_scope_day ON gemini_requests(scope, day);
CREATE TABLE IF NOT EXISTS gemini_cooldowns (
  scope TEXT PRIMARY KEY,
  until_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS digest_parts (
  digest_id INTEGER NOT NULL REFERENCES digests(id) ON DELETE CASCADE,
  window_end INTEGER NOT NULL,
  part INTEGER NOT NULL,
  plan TEXT NOT NULL,
  message_ids TEXT,
  sending_at INTEGER,
  asset_bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(digest_id, window_end, part)
);
CREATE TABLE IF NOT EXISTS digest_run_budget (
  digest_id INTEGER NOT NULL REFERENCES digests(id) ON DELETE CASCADE,
  window_end INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  snapshot TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(digest_id, window_end)
);

CREATE TABLE IF NOT EXISTS gemini_health (
  route TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  paused_until INTEGER NOT NULL DEFAULT 0,
  pause_ms INTEGER NOT NULL DEFAULT 0,
  probe_until INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS digest_unit_attempts (
  digest_id INTEGER NOT NULL,
  window_end INTEGER NOT NULL,
  unit TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  PRIMARY KEY(digest_id, window_end, unit),
  FOREIGN KEY(digest_id, window_end) REFERENCES digest_run_budget(digest_id, window_end) ON DELETE CASCADE
);
