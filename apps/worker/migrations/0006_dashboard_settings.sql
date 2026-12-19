-- Encrypted dashboard-managed configuration. Values are AES-GCM encrypted
-- by the Worker using a key derived from SESSION_SECRET.
CREATE TABLE IF NOT EXISTS app_settings (
  setting_key TEXT PRIMARY KEY,
  value_cipher TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
