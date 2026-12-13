-- AI-authored presentations. The AI client owns content and visual decisions;
-- ContextForge stores structured slide data and source-document references.
CREATE TABLE IF NOT EXISTS presentations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  description TEXT,
  presentation_type TEXT,
  source_document_ids_json TEXT NOT NULL DEFAULT '[]',
  design_json TEXT NOT NULL DEFAULT '{}',
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS presentations_updated_idx
  ON presentations(updated_at DESC);
CREATE INDEX IF NOT EXISTS presentations_title_idx
  ON presentations(title);

CREATE TABLE IF NOT EXISTS presentation_slides (
  slide_id TEXT NOT NULL,
  presentation_id TEXT NOT NULL REFERENCES presentations(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0),
  title TEXT,
  layout TEXT NOT NULL DEFAULT 'default',
  content_json TEXT NOT NULL,
  speaker_notes TEXT,
  citations_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(presentation_id, slide_id),
  UNIQUE(presentation_id, position)
);
CREATE INDEX IF NOT EXISTS presentation_slides_order_idx
  ON presentation_slides(presentation_id, position);
