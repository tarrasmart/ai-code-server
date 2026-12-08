-- Control-plane schema version 1.
-- Forward-only: never edited after reaching staging; changes go into a new numbered file (expand, then contract).
-- No column may hold work content; tools/schema/check.py compares every column with its allow-list.

CREATE TABLE accounts (
  account_id    TEXT    NOT NULL PRIMARY KEY,
  fuid_hash     TEXT    NOT NULL UNIQUE,
  fuid_sealed   BLOB    NOT NULL,
  created_day   TEXT    NOT NULL,
  last_seen_day TEXT    NOT NULL,
  reset_at      INTEGER,
  list_chain    INTEGER NOT NULL DEFAULT 0,
  list_head     INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE devices (
  device_id       TEXT    NOT NULL PRIMARY KEY,
  account_id      TEXT    NOT NULL REFERENCES accounts (account_id) ON DELETE CASCADE,
  kind            TEXT    NOT NULL CHECK (kind IN ('phone', 'tablet', 'computer')),
  client          TEXT    NOT NULL CHECK (client IN ('app', 'connector')),
  status          TEXT    NOT NULL CHECK (status IN ('guest', 'listed', 'removed')),
  identity_key    BLOB    NOT NULL CHECK (length(identity_key) = 32),
  noise_key       BLOB    NOT NULL CHECK (length(noise_key) = 32),
  noise_key_sig   BLOB    NOT NULL CHECK (length(noise_key_sig) = 64),
  noise_not_after INTEGER NOT NULL,
  proto_major     INTEGER NOT NULL,
  proto_minor     INTEGER NOT NULL,
  added_at        INTEGER NOT NULL,
  removed_at      INTEGER
) STRICT;

CREATE INDEX devices_account_id ON devices (account_id);

CREATE TABLE push_tokens (
  device_id  TEXT    NOT NULL PRIMARY KEY REFERENCES devices (device_id) ON DELETE CASCADE,
  account_id TEXT    NOT NULL,
  fcm_token  TEXT    NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX push_tokens_account_id ON push_tokens (account_id);

CREATE TABLE device_lists (
  account_id TEXT    NOT NULL REFERENCES accounts (account_id) ON DELETE CASCADE,
  chain      INTEGER NOT NULL,
  version    INTEGER NOT NULL,
  op         TEXT    NOT NULL CHECK (op IN ('genesis', 'add', 'rename', 'remove', 'rotate', 'rebind', 'recovery', 'recover', 'block', 'checkpoint')),
  signer     TEXT,
  entry      BLOB    NOT NULL CHECK (length(entry) <= 65536),
  entry_hash BLOB    NOT NULL CHECK (length(entry_hash) = 32),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, chain, version),
  CHECK (signer IS NOT NULL OR op = 'block')
) STRICT;

CREATE TABLE shares (
  share_id         TEXT    NOT NULL PRIMARY KEY,
  owner_account_id TEXT    NOT NULL REFERENCES accounts (account_id) ON DELETE CASCADE,
  owner_device_id  TEXT    NOT NULL,
  role             TEXT    NOT NULL CHECK (role IN ('view', 'terminal', 'workspace', 'developer', 'owner')),
  state            TEXT    NOT NULL CHECK (state IN ('open', 'active')),
  created_at       INTEGER NOT NULL,
  expires_at       INTEGER NOT NULL,
  extended         INTEGER NOT NULL DEFAULT 0 CHECK (extended IN (0, 1))
) STRICT;

CREATE INDEX shares_owner_account_id ON shares (owner_account_id);
CREATE INDEX shares_expires_at ON shares (expires_at);

CREATE TABLE share_members (
  share_id     TEXT    NOT NULL REFERENCES shares (share_id) ON DELETE CASCADE,
  account_id   TEXT    NOT NULL REFERENCES accounts (account_id) ON DELETE CASCADE,
  device_id    TEXT    NOT NULL,
  state        TEXT    NOT NULL CHECK (state IN ('requested', 'allowed')),
  requested_at INTEGER NOT NULL,
  lapses_at    INTEGER,
  allowed_at   INTEGER,
  PRIMARY KEY (share_id, account_id)
) STRICT;

CREATE INDEX share_members_account_id ON share_members (account_id);

CREATE TABLE purchases (
  token_hash    TEXT    NOT NULL PRIMARY KEY,
  token_sealed  BLOB    NOT NULL,
  product_id    TEXT    NOT NULL CHECK (product_id IN ('code_pro', 'code_founder')),
  base_plan     TEXT,
  offer         TEXT,
  plan          TEXT    NOT NULL CHECK (plan IN ('pro', 'founder', 'team')),
  source        TEXT    NOT NULL CHECK (source IN ('subscription', 'one_time', 'promo')),
  play_state    TEXT    NOT NULL CHECK (play_state IN ('active', 'trial', 'grace', 'on_hold', 'paused', 'canceled', 'expired', 'revoked', 'pending')),
  period_end    INTEGER,
  checked_at    INTEGER NOT NULL,
  next_check_at INTEGER NOT NULL,
  acknowledged  INTEGER NOT NULL DEFAULT 0 CHECK (acknowledged IN (0, 1)),
  account_id    TEXT    REFERENCES accounts (account_id) ON DELETE SET NULL,
  state_since   INTEGER NOT NULL,
  created_at    INTEGER NOT NULL
) STRICT;

CREATE INDEX purchases_account_id ON purchases (account_id);
CREATE INDEX purchases_next_check_at ON purchases (next_check_at);

CREATE TABLE founder_sales (
  token_hash   TEXT    NOT NULL PRIMARY KEY,
  sold_at      INTEGER NOT NULL,
  voided_at    INTEGER,
  closes_offer INTEGER NOT NULL DEFAULT 0 CHECK (closes_offer IN (0, 1))
) STRICT;

CREATE TABLE deletions (
  job_id       TEXT    NOT NULL PRIMARY KEY,
  fuid_hash    TEXT    NOT NULL UNIQUE,
  fuid_sealed  BLOB    NOT NULL,
  requested_at INTEGER NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT
) STRICT;

CREATE TABLE usage_daily (
  day    TEXT    NOT NULL,
  metric TEXT    NOT NULL,
  value  INTEGER NOT NULL,
  PRIMARY KEY (day, metric)
) STRICT;

CREATE TABLE milestones_daily (
  day         TEXT    NOT NULL,
  milestone   TEXT    NOT NULL CHECK (milestone IN ('workspace_ready', 'agent_session_within_24h', 'survived_10_min_screen_off')),
  app_version TEXT    NOT NULL,
  count       INTEGER NOT NULL,
  PRIMARY KEY (day, milestone, app_version)
) STRICT;
