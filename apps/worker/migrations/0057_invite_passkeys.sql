-- edgechat-migration-phase: expand
CREATE TABLE invite_passkeys (
  user_id TEXT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL UNIQUE,
  public_key BLOB NOT NULL,
  origin TEXT NOT NULL,
  counter INTEGER NOT NULL
) STRICT;

CREATE TABLE invite_passkey_challenges (
  device_id TEXT NOT NULL REFERENCES devices(device_id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('enroll','issue')),
  challenge TEXT NOT NULL,
  origin TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, purpose)
) STRICT;
