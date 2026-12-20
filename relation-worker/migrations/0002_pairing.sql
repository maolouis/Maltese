-- T-56 schema v2. Existing relation rows and their IDs are never rewritten.
CREATE TABLE IF NOT EXISTS active_partners (
  account_id TEXT PRIMARY KEY REFERENCES accounts(account_id) ON DELETE CASCADE
);
INSERT OR IGNORE INTO active_partners(account_id)
  SELECT account_lo FROM relations WHERE status = 'active';
INSERT OR IGNORE INTO active_partners(account_id)
  SELECT account_hi FROM relations WHERE status = 'active';

-- The occupancy row represents at least one active relation, including legacy
-- multi-partner accounts. Such accounts remain occupied until their last active
-- relation is revoked. The checks and writes execute in the same SQLite write.
CREATE TRIGGER IF NOT EXISTS active_partner_before_insert
BEFORE INSERT ON relations WHEN NEW.status = 'active'
BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM active_partners WHERE account_id IN (NEW.account_lo, NEW.account_hi))
    THEN RAISE(ABORT, 'active_partner_conflict') END;
END;
CREATE TRIGGER IF NOT EXISTS active_partner_before_update
BEFORE UPDATE OF status, account_lo, account_hi ON relations
WHEN NEW.status = 'active' AND (OLD.status <> 'active' OR NEW.account_lo <> OLD.account_lo OR NEW.account_hi <> OLD.account_hi)
BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM active_partners WHERE account_id IN (NEW.account_lo, NEW.account_hi))
    THEN RAISE(ABORT, 'active_partner_conflict') END;
END;
CREATE TRIGGER IF NOT EXISTS active_partner_after_insert
AFTER INSERT ON relations WHEN NEW.status = 'active'
BEGIN
  INSERT OR IGNORE INTO active_partners(account_id) VALUES (NEW.account_lo), (NEW.account_hi);
END;
CREATE TRIGGER IF NOT EXISTS active_partner_after_update
AFTER UPDATE OF status, account_lo, account_hi ON relations
BEGIN
  DELETE FROM active_partners WHERE account_id IN (OLD.account_lo, OLD.account_hi)
    AND NOT EXISTS (SELECT 1 FROM relations r WHERE r.status = 'active' AND (r.account_lo = active_partners.account_id OR r.account_hi = active_partners.account_id));
  INSERT OR IGNORE INTO active_partners(account_id) SELECT NEW.account_lo WHERE NEW.status = 'active';
  INSERT OR IGNORE INTO active_partners(account_id) SELECT NEW.account_hi WHERE NEW.status = 'active';
END;
CREATE TRIGGER IF NOT EXISTS active_partner_after_delete
AFTER DELETE ON relations
BEGIN
  DELETE FROM active_partners WHERE account_id IN (OLD.account_lo, OLD.account_hi)
    AND NOT EXISTS (SELECT 1 FROM relations r WHERE r.status = 'active' AND (r.account_lo = active_partners.account_id OR r.account_hi = active_partners.account_id));
END;

CREATE TABLE IF NOT EXISTS pair_codes (
  code_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
  code_hmac TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  revoked_at INTEGER,
  CHECK (expires_at > created_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pair_codes_live_account ON pair_codes(account_id) WHERE used_at IS NULL AND revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS pair_requests (
  request_id TEXT PRIMARY KEY,
  from_account TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
  to_account TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
  code_id TEXT NOT NULL UNIQUE REFERENCES pair_codes(code_id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  CHECK (from_account <> to_account)
);
-- 双向撮合候选。两个方向各自 claim 对方的码后才进入 awaiting_confirmations；
-- 两端都显式 confirm 才在同一事务里建立 relations 行。没有单方自动绑定路径。
CREATE TABLE IF NOT EXISTS pair_candidates (
  candidate_id TEXT PRIMARY KEY,
  account_lo TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
  account_hi TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('waiting_reciprocal','awaiting_confirmations','active','cancelled','rejected','expired','blocked')),
  confirmed_lo INTEGER NOT NULL DEFAULT 0 CHECK (confirmed_lo IN (0,1)),
  confirmed_hi INTEGER NOT NULL DEFAULT 0 CHECK (confirmed_hi IN (0,1)),
  requested_lo INTEGER NOT NULL DEFAULT 0 CHECK (requested_lo IN (0,1)),
  requested_hi INTEGER NOT NULL DEFAULT 0 CHECK (requested_hi IN (0,1)),
  created_by TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
  resolved_by TEXT REFERENCES accounts(account_id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  relation_id TEXT REFERENCES relations(relation_id),
  CHECK (account_lo < account_hi)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pair_candidates_pending ON pair_candidates(account_lo,account_hi) WHERE state IN ('waiting_reciprocal','awaiting_confirmations');
CREATE INDEX IF NOT EXISTS idx_pair_candidates_expiry ON pair_candidates(state,expires_at);
CREATE TABLE IF NOT EXISTS pair_idempotency (
  account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(account_id,key)
);
CREATE TABLE IF NOT EXISTS blocks (
  blocker_account TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
  blocked_account TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(blocker_account,blocked_account),
  CHECK (blocker_account <> blocked_account)
);
CREATE TRIGGER IF NOT EXISTS blocked_partner_before_insert
BEFORE INSERT ON relations WHEN NEW.status = 'active'
BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM blocks WHERE (blocker_account=NEW.account_lo AND blocked_account=NEW.account_hi) OR (blocker_account=NEW.account_hi AND blocked_account=NEW.account_lo))
    THEN RAISE(ABORT, 'blocked_partner') END;
END;
CREATE TRIGGER IF NOT EXISTS blocked_partner_before_update
BEFORE UPDATE OF status, account_lo, account_hi ON relations WHEN NEW.status = 'active'
BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM blocks WHERE (blocker_account=NEW.account_lo AND blocked_account=NEW.account_hi) OR (blocker_account=NEW.account_hi AND blocked_account=NEW.account_lo))
    THEN RAISE(ABORT, 'blocked_partner') END;
END;
CREATE TABLE IF NOT EXISTS reports (
  report_id TEXT PRIMARY KEY,
  reporter_account TEXT NOT NULL REFERENCES accounts(account_id),
  reported_account TEXT NOT NULL REFERENCES accounts(account_id),
  reason TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','reviewing','resolved','dismissed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (reporter_account <> reported_account)
);
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL CHECK(count >= 0),
  reset_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS report_audit (
  audit_id TEXT PRIMARY KEY,
  report_id TEXT REFERENCES reports(report_id),
  action TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS account_credentials (
  account_id TEXT PRIMARY KEY REFERENCES accounts(account_id) ON DELETE CASCADE,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  recovery_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_expiry ON rate_limits(reset_at);
