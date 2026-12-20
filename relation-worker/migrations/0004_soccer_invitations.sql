-- Invitations stay separate from matches so an invitation never starts a round.
CREATE TABLE IF NOT EXISTS soccer_invitations (
  match_id TEXT PRIMARY KEY,
  relation_id TEXT NOT NULL REFERENCES relations(relation_id),
  inviter TEXT NOT NULL REFERENCES accounts(account_id),
  state TEXT NOT NULL CHECK (state IN ('pending','accepted','rejected','cancelled','expired','aborted')),
  version INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  last_action_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS soccer_one_pending_invitation ON soccer_invitations(relation_id) WHERE state='pending';
CREATE TABLE IF NOT EXISTS soccer_invitation_actions (
  match_id TEXT NOT NULL REFERENCES soccer_invitations(match_id),
  actor TEXT NOT NULL REFERENCES accounts(account_id),
  client_action_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('create','accept','reject','cancel')),
  request_hash TEXT NOT NULL,
  PRIMARY KEY(match_id,actor,client_action_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS soccer_invitation_create_key ON soccer_invitation_actions(actor,client_action_id) WHERE kind='create';
