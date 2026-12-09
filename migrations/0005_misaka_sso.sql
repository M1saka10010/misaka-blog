CREATE TABLE admin_login_attempts (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  state_hash TEXT NOT NULL UNIQUE,
  nonce TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT NOT NULL
);

CREATE INDEX admin_login_attempts_expires_at_idx ON admin_login_attempts(expires_at);

ALTER TABLE admin_sessions ADD COLUMN issuer TEXT;
ALTER TABLE admin_sessions ADD COLUMN subject TEXT;
ALTER TABLE admin_sessions ADD COLUMN display_name TEXT;
