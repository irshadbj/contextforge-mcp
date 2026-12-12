ALTER TABLE documents ADD COLUMN checksum TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS documents_checksum_unique_idx ON documents(checksum) WHERE checksum IS NOT NULL;

ALTER TABLE oauth_codes ADD COLUMN scope TEXT NOT NULL DEFAULT 'contextforge.read';
ALTER TABLE oauth_tokens ADD COLUMN scope TEXT NOT NULL DEFAULT 'contextforge.read';
