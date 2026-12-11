-- edgechat-migration-phase: expand
CREATE TABLE invite_passkey_grants (
  credential_id TEXT NOT NULL REFERENCES passkeys(credential_id) ON DELETE CASCADE,
  origin TEXT NOT NULL,
  PRIMARY KEY (credential_id, origin)
) STRICT;
