-- 0033_grant_scope: distinguish durable fingerprint grants from current-run grants.
CREATE TABLE grants_new (
  fingerprint  TEXT NOT NULL,
  tool_name    TEXT NOT NULL,
  grant_scope  TEXT NOT NULL,
  scope_kind   TEXT NOT NULL CHECK (scope_kind IN ('fingerprint', 'run')),
  scope_id     TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  PRIMARY KEY (fingerprint, scope_kind, scope_id)
);

INSERT INTO grants_new (fingerprint, tool_name, grant_scope, scope_kind, scope_id, created_at, expires_at)
SELECT fingerprint, tool_name, grant_scope, 'fingerprint', '', created_at, expires_at FROM grants;
DROP TABLE grants;
ALTER TABLE grants_new RENAME TO grants;
CREATE INDEX idx_grants_expiry ON grants(expires_at);
