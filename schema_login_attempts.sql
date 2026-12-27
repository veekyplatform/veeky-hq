-- Failed login attempts, used to throttle /api/auth/login.
-- Metadata only: when, from which address, and whether an account existed.
-- The password and its hash are never written here.
CREATE TABLE IF NOT EXISTS login_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip TEXT NOT NULL,
  account_key TEXT NOT NULL DEFAULT 'gate',
  account_exists INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_login_attempts_ip ON login_attempts (ip, created_at);
CREATE INDEX IF NOT EXISTS idx_login_attempts_account ON login_attempts (account_key, created_at);
CREATE INDEX IF NOT EXISTS idx_login_attempts_time ON login_attempts (created_at);
