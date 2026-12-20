-- T-57: persisted match snapshots, round results and idempotent commands.
CREATE TABLE IF NOT EXISTS soccer_matches (
  match_id TEXT PRIMARY KEY,
  relation_id TEXT NOT NULL REFERENCES relations(relation_id),
  first_attacker TEXT NOT NULL REFERENCES accounts(account_id),
  status TEXT NOT NULL CHECK (status IN ('playing', 'finished', 'aborted')),
  turn INTEGER NOT NULL DEFAULT 1 CHECK (turn BETWEEN 1 AND 6),
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  last_action_id TEXT,
  score_lo INTEGER NOT NULL DEFAULT 0 CHECK (score_lo BETWEEN 0 AND 3),
  score_hi INTEGER NOT NULL DEFAULT 0 CHECK (score_hi BETWEEN 0 AND 3),
  deadline_at INTEGER NOT NULL,
  paused_at INTEGER,
  last_seen_lo INTEGER NOT NULL,
  last_seen_hi INTEGER NOT NULL,
  winner_account TEXT REFERENCES accounts(account_id),
  end_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS soccer_one_playing_per_relation
  ON soccer_matches(relation_id) WHERE status = 'playing';

CREATE TABLE IF NOT EXISTS soccer_rounds (
  match_id TEXT NOT NULL REFERENCES soccer_matches(match_id),
  turn INTEGER NOT NULL CHECK (turn BETWEEN 1 AND 6),
  attacker TEXT NOT NULL REFERENCES accounts(account_id),
  shot TEXT CHECK (shot IN ('left', 'center', 'right')),
  save TEXT CHECK (save IN ('left', 'center', 'right')),
  passed INTEGER NOT NULL DEFAULT 0 CHECK (passed IN (0, 1)),
  goal INTEGER CHECK (goal IN (0, 1)),
  settled_at INTEGER,
  PRIMARY KEY (match_id, turn)
);

CREATE TABLE IF NOT EXISTS soccer_actions (
  match_id TEXT NOT NULL REFERENCES soccer_matches(match_id),
  client_action_id TEXT NOT NULL,
  actor TEXT NOT NULL REFERENCES accounts(account_id),
  turn INTEGER NOT NULL CHECK (turn BETWEEN 1 AND 6),
  kind TEXT NOT NULL CHECK (kind IN ('create', 'pass', 'shot', 'save', 'resign')),
  request_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (match_id, actor, client_action_id),
  UNIQUE (match_id, turn, actor, kind)
);
CREATE UNIQUE INDEX IF NOT EXISTS soccer_create_request ON soccer_actions(actor, client_action_id) WHERE kind='create';
