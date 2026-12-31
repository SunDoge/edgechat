-- edgechat-migration-phase: expand
CREATE TABLE chat_invites (
  invite_id TEXT PRIMARY KEY,
  creator_id TEXT NOT NULL REFERENCES users(user_id),
  token_hash TEXT NOT NULL UNIQUE,
  code_hash TEXT NOT NULL UNIQUE,
  allow_registration INTEGER NOT NULL CHECK (allow_registration IN (0, 1)),
  code_expires_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX chat_invites_creator ON chat_invites(creator_id, expires_at);
CREATE INDEX chat_invites_expiry ON chat_invites(expires_at);

CREATE TABLE chat_claims (
  invite_id TEXT PRIMARY KEY NOT NULL REFERENCES chat_invites(invite_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  claimed_at INTEGER NOT NULL
) STRICT;
CREATE INDEX chat_claims_user ON chat_claims(user_id, claimed_at);

CREATE TABLE chat_completions (
  invite_id TEXT PRIMARY KEY REFERENCES chat_claims(invite_id) ON DELETE CASCADE,
  room_id TEXT NOT NULL REFERENCES rooms(room_id) ON DELETE CASCADE
) STRICT;
