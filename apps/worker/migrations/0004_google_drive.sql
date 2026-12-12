-- Google Drive integration: one connected Google account per ContextForge deployment.
CREATE TABLE IF NOT EXISTS google_drive_connections (
  id TEXT PRIMARY KEY CHECK (id = 'primary'),
  google_email TEXT,
  access_token_cipher TEXT NOT NULL,
  refresh_token_cipher TEXT NOT NULL,
  token_expires_at INTEGER NOT NULL,
  granted_scopes TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS google_drive_oauth_states (
  state_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS google_drive_oauth_states_expiry_idx
  ON google_drive_oauth_states(expires_at);

ALTER TABLE documents ADD COLUMN source_type TEXT NOT NULL DEFAULT 'local';
ALTER TABLE documents ADD COLUMN source_provider TEXT;
ALTER TABLE documents ADD COLUMN source_file_id TEXT;
ALTER TABLE documents ADD COLUMN source_revision TEXT;
ALTER TABLE documents ADD COLUMN source_url TEXT;

CREATE INDEX IF NOT EXISTS documents_source_file_idx
  ON documents(source_provider, source_file_id);

CREATE TABLE IF NOT EXISTS google_drive_sources (
  id TEXT PRIMARY KEY,
  drive_file_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  parent_folder_id TEXT,
  web_view_link TEXT,
  modified_time TEXT,
  revision_id TEXT,
  md5_checksum TEXT,
  document_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
  sync_status TEXT NOT NULL DEFAULT 'selected'
    CHECK (sync_status IN ('selected','indexed','stale','missing','error')),
  last_synced_at TEXT,
  last_error TEXT,
  selected_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS google_drive_sources_status_idx
  ON google_drive_sources(sync_status);

CREATE TABLE IF NOT EXISTS google_drive_sync_state (
  id TEXT PRIMARY KEY CHECK (id = 'primary'),
  start_page_token TEXT,
  last_sync_at TEXT,
  next_scheduled_sync_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO google_drive_sync_state(id) VALUES ('primary');
