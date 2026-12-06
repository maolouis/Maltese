-- Maltese T-31 relation service — D1 schema v1 (frozen in M0, 2026-12-04)
--
-- 权威参考：docs/research-t31-cf-workers-webrtc-delta.md §2.2–2.4
--
-- 红线（relation-worker/tests/schema.test.ts 强制校验）：
--   * 只有 accounts / devices / relations / relation_invites / presence_snapshots /
--     rtc_sessions / rtc_signals / reminder_configs 这 8 张表。
--   * 绝不建群聊相关表（group / groups / group_members / group_messages / chats / messages）。
--   * 绝不存聊天、剪贴板、通知、待办、窗口标题、路径等正文列；只存 token 的 SHA-256 哈希。
--   * 2.0.9 不含群聊；reminder_configs 只存配置，服务端不做 cron / push。
--
-- 所有时间戳均为 Unix epoch 秒（INTEGER）。

CREATE TABLE accounts (
  account_id        TEXT PRIMARY KEY,
  display_name      TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 24),
  invite_code_hash  TEXT NOT NULL UNIQUE,
  recovery_code_hash TEXT,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at        INTEGER NOT NULL,
  revoked_at        INTEGER
);

-- device_token / refresh_token 只存 SHA-256（256-bit 随机值，Tauri keyring 存客户端）。
CREATE TABLE devices (
  device_id          TEXT PRIMARY KEY CHECK (length(device_id) BETWEEN 8 AND 64),
  account_id         TEXT NOT NULL REFERENCES accounts (account_id) ON DELETE CASCADE,
  device_name        TEXT NOT NULL CHECK (length(device_name) BETWEEN 1 AND 32),
  platform           TEXT NOT NULL CHECK (platform IN ('windows', 'macos', 'linux', 'android', 'ios', 'unknown')),
  app_version        TEXT NOT NULL CHECK (length(app_version) <= 32),
  device_token_hash  TEXT NOT NULL UNIQUE CHECK (length(device_token_hash) = 64),
  refresh_token_hash TEXT NOT NULL UNIQUE CHECK (length(refresh_token_hash) = 64),
  token_issued_at    INTEGER NOT NULL,
  revoked_at         INTEGER,
  created_at         INTEGER NOT NULL,
  last_seen_at       INTEGER
);

-- 关系双方按 UUID 字典序存为 account_lo / account_hi：
-- 同一对账号永远只有一行，天然挡住 A→B 与 B→A 的双向重复。
CREATE TABLE relations (
  relation_id    TEXT PRIMARY KEY,
  account_lo     TEXT NOT NULL REFERENCES accounts (account_id) ON DELETE CASCADE,
  account_hi     TEXT NOT NULL REFERENCES accounts (account_id) ON DELETE CASCADE,
  requested_by   TEXT NOT NULL REFERENCES accounts (account_id) ON DELETE CASCADE,
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'blocked', 'revoked')),
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  UNIQUE (account_lo, account_hi),
  CHECK (account_lo < account_hi)
);

-- 8 位一次性邀请码：10 分钟过期、哈希入库、重放由 used_at 挡住。
CREATE TABLE relation_invites (
  invite_id          TEXT PRIMARY KEY,
  inviter_account_id TEXT NOT NULL REFERENCES accounts (account_id) ON DELETE CASCADE,
  code_hash          TEXT NOT NULL UNIQUE,
  expires_at         INTEGER NOT NULL,
  used_at            INTEGER,
  created_at         INTEGER NOT NULL,
  CHECK (expires_at > created_at)
);

-- 每个账号一行最新快照（最后写入者胜），60s 心跳对应每分钟恰好一行写入；
-- 离线由 updated_at + 90s 判定，不存历史。
CREATE TABLE presence_snapshots (
  account_id    TEXT PRIMARY KEY REFERENCES accounts (account_id) ON DELETE CASCADE,
  character_id  TEXT NOT NULL CHECK (character_id IN ('xiaobai', 'xiaojimao', 'duo', 'unknown')),
  online        INTEGER NOT NULL CHECK (online IN (0, 1)),
  action        TEXT NOT NULL CHECK (action IN (
    'idle', 'attention', 'working', 'affectionate', 'eating', 'sleeping',
    'celebrate', 'playing', 'held', 'shy', 'relax', 'upset'
  )),
  energy        INTEGER NOT NULL CHECK (energy BETWEEN 0 AND 5),
  mood          INTEGER NOT NULL CHECK (mood BETWEEN 0 AND 5),
  bond          INTEGER NOT NULL CHECK (bond BETWEEN 0 AND 5),
  focus         INTEGER NOT NULL CHECK (focus BETWEEN 0 AND 5),
  sleep_mode    TEXT CHECK (sleep_mode IS NULL OR sleep_mode IN ('manual', 'idle')),
  status_text   TEXT CHECK (status_text IS NULL OR length(status_text) <= 40),
  updated_at    INTEGER NOT NULL,
  seq           INTEGER NOT NULL CHECK (seq >= 0)
);

CREATE TABLE rtc_sessions (
  session_id          TEXT PRIMARY KEY,
  relation_id         TEXT NOT NULL REFERENCES relations (relation_id) ON DELETE CASCADE,
  initiator_account_id TEXT NOT NULL REFERENCES accounts (account_id) ON DELETE CASCADE,
  peer_account_id     TEXT NOT NULL REFERENCES accounts (account_id) ON DELETE CASCADE,
  transport           TEXT NOT NULL DEFAULT 'p2p' CHECK (transport IN ('p2p', 'relay')),
  state               TEXT NOT NULL DEFAULT 'offered' CHECK (state IN ('offered', 'answered', 'connected', 'failed', 'closed')),
  created_at          INTEGER NOT NULL,
  expires_at          INTEGER NOT NULL,
  closed_at           INTEGER,
  CHECK (initiator_account_id <> peer_account_id),
  CHECK (expires_at > created_at)
);

-- 信令 120s TTL 在数据库层硬约束；payload_bytes 上限按 kind 区分（SDP 8KB / ICE 2KB / bye 2KB）。
CREATE TABLE rtc_signals (
  id               TEXT PRIMARY KEY,
  session_id       TEXT NOT NULL REFERENCES rtc_sessions (session_id) ON DELETE CASCADE,
  from_account     TEXT NOT NULL REFERENCES accounts (account_id) ON DELETE CASCADE,
  kind             TEXT NOT NULL CHECK (kind IN ('offer', 'answer', 'ice', 'bye')),
  payload          TEXT NOT NULL,
  payload_bytes    INTEGER NOT NULL CHECK (payload_bytes >= 0),
  seq              INTEGER NOT NULL CHECK (seq >= 0),
  created_at       INTEGER NOT NULL,
  expires_at       INTEGER NOT NULL,
  consumed_at      INTEGER,
  CHECK (expires_at = created_at + 120),
  CHECK (
    (kind = 'ice' AND payload_bytes BETWEEN 1 AND 2048)
    OR (kind IN ('offer', 'answer') AND payload_bytes BETWEEN 1 AND 8192)
    OR (kind = 'bye' AND payload_bytes <= 2048)
  )
);

-- 只存提醒配置（时间 / 时区 / DND / snooze），不含正文；
-- 2.0.9 由本机托盘执行，服务端不建 cron、不发推送。
CREATE TABLE reminder_configs (
  reminder_id       TEXT PRIMARY KEY,
  account_id        TEXT NOT NULL REFERENCES accounts (account_id) ON DELETE CASCADE,
  kind              TEXT NOT NULL CHECK (kind IN ('water', 'off_work', 'stand_up')),
  local_time        TEXT NOT NULL CHECK (local_time GLOB '[0-2][0-9]:[0-5][0-9]'),
  repeat_rule       TEXT NOT NULL DEFAULT 'daily' CHECK (repeat_rule IN ('daily', 'weekdays')),
  enabled           INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  quiet_hours_start TEXT CHECK (quiet_hours_start IS NULL OR quiet_hours_start GLOB '[0-2][0-9]:[0-5][0-9]'),
  quiet_hours_end   TEXT CHECK (quiet_hours_end IS NULL OR quiet_hours_end GLOB '[0-2][0-9]:[0-5][0-9]'),
  timezone          TEXT CHECK (timezone IS NULL OR length(timezone) <= 64),
  snooze_minutes    INTEGER CHECK (snooze_minutes IS NULL OR snooze_minutes IN (5, 10, 15)),
  snooze_max        INTEGER CHECK (snooze_max IS NULL OR snooze_max BETWEEN 0 AND 3),
  updated_at        INTEGER NOT NULL
);

CREATE INDEX idx_devices_account ON devices (account_id);
CREATE INDEX idx_relations_lo ON relations (account_lo, status);
CREATE INDEX idx_relations_hi ON relations (account_hi, status);
CREATE INDEX idx_relation_invites_inviter ON relation_invites (inviter_account_id, expires_at);
CREATE INDEX idx_presence_updated ON presence_snapshots (updated_at);
CREATE INDEX idx_rtc_sessions_relation ON rtc_sessions (relation_id, state);
CREATE INDEX idx_rtc_sessions_peer ON rtc_sessions (peer_account_id, state);
CREATE INDEX idx_rtc_signals_session ON rtc_signals (session_id, seq);
CREATE INDEX idx_rtc_signals_expires ON rtc_signals (expires_at);
CREATE INDEX idx_reminder_configs_account ON reminder_configs (account_id, enabled);
