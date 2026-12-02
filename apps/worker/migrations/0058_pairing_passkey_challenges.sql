-- edgechat-migration-phase: expand
CREATE TABLE pairing_passkey_challenges (
  device_id TEXT PRIMARY KEY REFERENCES devices(device_id) ON DELETE CASCADE,
  target_hash TEXT NOT NULL,
  challenge TEXT NOT NULL,
  origin TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
