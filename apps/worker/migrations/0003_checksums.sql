ALTER TABLE documents ADD COLUMN checksum TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS documents_checksum_unique_idx ON documents(checksum) WHERE checksum IS NOT NULL;
