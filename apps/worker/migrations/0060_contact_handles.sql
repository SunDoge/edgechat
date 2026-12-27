-- edgechat-migration-phase: expand
ALTER TABLE users ADD COLUMN contact_handle TEXT COLLATE NOCASE
  CHECK (contact_handle IS NULL OR (
    length(contact_handle) BETWEEN 3 AND 24
    AND contact_handle GLOB '[a-z]*'
    AND contact_handle NOT GLOB '*[^a-z0-9_]*'
  ));

CREATE UNIQUE INDEX users_contact_handle ON users(contact_handle) WHERE contact_handle IS NOT NULL;

-- Password registrations must also respect names claimed by existing accounts.
CREATE TRIGGER reserve_contact_handle BEFORE INSERT ON users
WHEN EXISTS (SELECT 1 FROM users WHERE contact_handle = NEW.localpart)
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: users.contact_handle');
END;
