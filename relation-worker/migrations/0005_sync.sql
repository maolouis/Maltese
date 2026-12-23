-- T-70 schema v5: cloud todo sync (physical summary column <-> wire title JSON).
-- Privacy red line: NO chat, clipboard, notification, path, html, or token plaintext columns.
CREATE TABLE IF NOT EXISTS sync_items (
  account_id            TEXT NOT NULL REFERENCES accounts(account_id),
  item_id               TEXT NOT NULL CHECK (length(item_id) BETWEEN 1 AND 96),
  summary               TEXT NOT NULL CHECK (length(summary) <= 500),
  completed             INTEGER NOT NULL CHECK (completed IN (0, 1)),
  created_at_ms         INTEGER NOT NULL CHECK (created_at_ms >= 0),
  completed_at_ms       INTEGER,
  started_at_ms         INTEGER,
  active_since_ms       INTEGER,
  elapsed_ms            INTEGER NOT NULL DEFAULT 0 CHECK (elapsed_ms >= 0),
  updated_at_ms         INTEGER NOT NULL CHECK (updated_at_ms >= 0),
  server_seq            INTEGER NOT NULL CHECK (server_seq > 0),
  last_op_id            TEXT NOT NULL CHECK (length(last_op_id) BETWEEN 1 AND 96),
  deleted               INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  purge_after_ms        INTEGER,
  updated_by_device_id  TEXT,
  PRIMARY KEY (account_id, item_id),
  CHECK (deleted = 0 OR summary = ''),
  CHECK ((deleted = 1 AND purge_after_ms IS NOT NULL) OR (deleted = 0 AND purge_after_ms IS NULL))
);
CREATE INDEX IF NOT EXISTS sync_items_account_seq_idx ON sync_items(account_id, server_seq);
CREATE INDEX IF NOT EXISTS sync_items_purge_idx ON sync_items(purge_after_ms) WHERE deleted = 1;

CREATE TABLE IF NOT EXISTS sync_ops (
  account_id     TEXT NOT NULL REFERENCES accounts(account_id),
  op_id          TEXT NOT NULL CHECK (length(op_id) BETWEEN 1 AND 96),
  item_id        TEXT NOT NULL CHECK (length(item_id) BETWEEN 1 AND 96),
  created_at_ms  INTEGER NOT NULL CHECK (created_at_ms >= 0),
  PRIMARY KEY (account_id, op_id)
);
CREATE INDEX IF NOT EXISTS sync_ops_created_idx ON sync_ops(account_id, created_at_ms);

CREATE TABLE IF NOT EXISTS sync_state (
  account_id               TEXT PRIMARY KEY REFERENCES accounts(account_id),
  sync_seq                 INTEGER NOT NULL DEFAULT 0 CHECK (sync_seq >= 0),
  tombstone_floor_seq      INTEGER NOT NULL DEFAULT 0 CHECK (tombstone_floor_seq >= 0),
  manifest_seq             INTEGER NOT NULL DEFAULT 0 CHECK (manifest_seq >= 0),
  manifest_updated_at_ms   INTEGER NOT NULL DEFAULT 0 CHECK (manifest_updated_at_ms >= 0),
  manifest_json            TEXT NOT NULL DEFAULT '{"seq":0,"updated_at_ms":0,"entries":[]}',
  last_cleanup_ms          INTEGER NOT NULL DEFAULT 0 CHECK (last_cleanup_ms >= 0)
);
