# ContextForge MCP

ContextForge is a private, source-grounded study library for AI assistants. Upload study materials, extract their text in your browser, and retrieve matching passages with page or slide citations through the Model Context Protocol (MCP).

## What it does

- Extracts text from PDFs, presentations, word-processing files, spreadsheets, and text documents in the browser.
- Preserves page and slide locations where the source format provides them, with compressed embedded-image previews.
- Indexes extracted passages in Cloudflare D1 using SQLite FTS5 full-text search.
- Provides a web dashboard for uploading, organizing, and indexing materials.
- Connects a selected-file Google Drive source, imports Google Docs/Sheets/Slides and supported files, and checks selected sources for changes manually and on a schedule.
- Exposes the library to compatible AI assistants through an authenticated MCP endpoint.

## Cloudflare architecture

ContextForge is designed to run on the Cloudflare Free plan within the applicable account quotas:

- **Workers** — serves the dashboard, application API, and Streamable HTTP MCP endpoint.
- **D1** — stores collections, document metadata, extracted text chunks, and the FTS5 search index.

Document parsing happens in the user's browser. The Worker receives extracted text and writes searchable chunks to D1. ContextForge does not require Vectorize, Workers AI, Queues, or a paid CPU allowance.

Cloudflare Free plan quotas and policies can change. Check current Workers and D1 limits before deploying or indexing a large library. This design does not use object storage and does not require an R2 subscription.

## Supported materials

| Format | Extraction |
|---|---|
| PDF | Browser-based text extraction, compressed page previews, and page references |
| PPTX | Slide text, embedded presentation images, and slide references |
| DOCX | Document text and embedded images |
| XLSX / XLS / CSV | Worksheet and table text |
| TXT / Markdown | Plain text |
| HTML | Visible page text |
| JPG / JPEG / PNG / WEBP / GIF | Compressed image attachment and preview; OCR is not included |
| Scanned PDFs | Not included; OCR is required |
| Legacy DOC / PPT | Convert to DOCX / PPTX first |

Original files stay on each user's device and are not uploaded to the server. Extraction runs locally in the browser. Extracted passages, document details, page/slide metadata, and compressed image previews are sent to the Worker and stored in D1. Image data is stored as JPEG data URIs inside each document's extracted-content record; no object-storage service is required. Keep a separate local backup of every source file.

## Google Drive source

See [Google Drive integration](docs/GOOGLE_DRIVE.md) for the selected-file access model, Google Cloud setup, token security, D1 migration, and synchronization behavior. Google Drive is optional; local uploads continue to work. The integration uses the `drive.file` scope rather than full-drive read access.

## Search behavior

Search uses **D1 FTS5 full-text keyword matching**. It is not vector or semantic search: a query generally needs to contain words that also occur in the source material. This design avoids paid vector infrastructure and keeps the deployment simpler.

## MCP tools

- `search_knowledge` — search indexed materials using full-text keyword matching.
- `get_study_context` — retrieve source-grounded passages with page or slide citations.
- `list_knowledge_documents` — list study materials and indexing status.
- `get_document` — return document metadata.
- `list_collections` — list study-material collections.
- `process_document` — re-index a document from its saved extracted text.
- `create_collection` — create a collection (write permission).
- `upload_document` — create and index a document from browser-extracted sections and a SHA-256 checksum (write permission).
- `update_document` — update document metadata and optionally replace its extracted sections (write permission).
- `delete_document` — permanently delete a document and its indexed passages (write permission).
- `delete_collection` — delete a collection and move its documents to Unsorted (write permission).\n\n### AI-authored presentations\n\nContextForge also provides presentation storage tools. The connected AI client decides the content, presentation type, slide sequence, visual design, diagrams, notes, and citations; ContextForge validates and stores the structured presentation. See [AI-authored presentations](docs/PRESENTATIONS.md) for the canonical JSON model, MCP tools, limits, and implementation status. The dashboard includes an AI-authored presentation library and browser viewer with slide navigation, speaker notes, citations, and exports to editable PPTX, standalone HTML, print-to-PDF, and canonical JSON. The canonical JSON remains the lossless source of truth; exporters translate supported visual elements.\n\nPresentation MCP tools: `create_presentation`, `get_presentation`, `list_presentations`, `update_presentation`, `update_presentation_slide`, `reorder_presentation_slides`, and `delete_presentation`. Read tools are available with read access; write tools require the MCP connection's write scope.

## Repository layout

- `apps/worker/` — Cloudflare Worker, MCP endpoint, application API, and D1 migrations.
- `apps/dashboard/` — React/Vite dashboard and browser-based document extraction.
- `docs/DEPLOYMENT.md` — step-by-step setup and deployment guide.

## Quick start

For the complete walkthrough, see the [Cloudflare deployment guide](docs/DEPLOYMENT.md).

1. Create a Cloudflare D1 database.
2. Add your own D1 database ID to `apps/worker/wrangler.toml`.
3. Configure the three required Worker secrets for the dashboard and MCP endpoint. Google Drive secrets and variables are optional.
4. Install dependencies and apply the D1 migration.
5. Build and deploy the Worker and dashboard.
6. Open the dashboard and connect your MCP client to the `/mcp` endpoint.

## Diagnostics and error reporting

- Every Worker request receives a request ID, returned in the `x-request-id` response header and included in structured API error responses.
- Worker logs include the request ID, HTTP method, route, response status, duration, error code, exception message, and stack trace. Request bodies, passwords, cookies, bearer tokens, and extracted document text are not written to these diagnostic logs.
- API failures use a structured error object with a stable `code`, human-readable `message`, `category`, `retryable` flag, `request_id`, and actionable `action`.
- The authenticated dashboard includes **Run diagnostics**, which checks D1 connectivity and verifies the required tables: `collections`, `documents`, `knowledge_chunks`, `knowledge_chunks_fts`, and `ingestion_jobs`.
- For a production issue, locate the matching request in Cloudflare Workers Logs using the request ID shown in the dashboard. Never share secrets, session cookies, or authorization headers when sharing logs.

## Security

- Store credentials as encrypted Worker secrets. Never place them in source control or browser assets.
- The dashboard uses an HttpOnly, Secure, SameSite=Strict signed session cookie.
- The MCP endpoint requires an Authorization Bearer token. OAuth read-only clients receive `contextforge.read`; clients requesting `contextforge.write` must explicitly approve write access on the consent screen. The legacy ADMIN_API_KEY has full read/write access.
- Each person or organization should deploy and manage its own private instance. The current dashboard is for one administrator and does not provide separate user accounts or per-user authorization.
- Consider upload quotas, malware scanning, rate limiting, backups, and audit logging before production use.

## Current limitations

- Search is keyword-based, not semantic.
- OCR for scanned PDFs and images is not included. PDF pages are saved as compressed visual previews; embedded PPTX/DOCX media and standalone images are stored as compressed previews.
- Legacy binary DOC/PPT files must be converted to DOCX/PPTX.
- Browser extraction is limited by the user's available memory and browser performance.
- The dashboard currently limits extracted text to 500,000 characters and compressed image data to 850 KB per document. Original-file SHA-256 checksums prevent duplicate records; repeat uploads prompt for merge or replace. Migration `0003_checksums.sql` adds the checksum and OAuth-scope columns. Each stored image is limited to 150 KB after compression.
- Test retrieval quality with Urdu and other non-Latin scripts before relying on large multilingual collections.
- Cloudflare Free plan quotas apply. Monitor D1 storage and read/write usage.
