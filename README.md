# ContextForge MCP

ContextForge is a private, source-grounded study library for AI assistants. Upload study materials, extract their text in your browser, and retrieve matching passages with page or slide citations through the Model Context Protocol (MCP).

## What it does

- Stores original study files in a private Cloudflare R2 bucket.
- Extracts text from PDFs, presentations, word-processing files, spreadsheets, and text documents in the browser.
- Preserves page and slide locations where the source format provides them.
- Indexes extracted passages in Cloudflare D1 using SQLite FTS5 full-text search.
- Provides a web dashboard for uploading, organizing, and indexing materials.
- Exposes the library to compatible AI assistants through an authenticated MCP endpoint.

## Cloudflare architecture

ContextForge is designed to run on the Cloudflare Free plan within the applicable account quotas:

- **Workers** — serves the dashboard, application API, and Streamable HTTP MCP endpoint.
- **D1** — stores collections, document metadata, extracted text chunks, and the FTS5 search index.
- **R2** — privately stores original study files.

Document parsing happens in the user's browser. The Worker receives extracted text and writes searchable chunks to D1. ContextForge does not require Vectorize, Workers AI, Queues, or a paid CPU allowance.

Cloudflare Free plan quotas and policies can change. R2 and D1 usage above their included allowances may incur charges or require a plan change. Check the current Cloudflare pricing and limits before uploading large libraries.

## Supported materials

| Format | Extraction |
|---|---|
| PDF | Browser-based text extraction with page references |
| PPTX | Slide text and slide references |
| DOCX | Document text |
| XLSX / XLS / CSV | Worksheet and table text |
| TXT / Markdown | Plain text |
| HTML | Visible page text |
| Scanned PDFs | Not included; OCR is required |
| Legacy DOC / PPT | Convert to DOCX / PPTX first |

Original files remain private in R2. Extracted passages and page/slide metadata are stored in D1. Text extraction runs locally in the browser; the file itself is uploaded to the deployment's private R2 bucket.

## Search behavior

Search uses **D1 FTS5 full-text keyword matching**. It is not vector or semantic search: a query generally needs to contain words that also occur in the source material. This design avoids paid vector infrastructure and keeps the deployment simpler.

## MCP tools

- `search_knowledge` — search indexed materials using full-text keyword matching.
- `get_study_context` — retrieve source-grounded passages with page or slide citations.
- `list_knowledge_documents` — list study materials and indexing status.
- `get_document` — return document metadata.
- `list_collections` — list study-material collections.
- `process_document` — re-index a document from its saved extracted text.

## Repository layout

- `apps/worker/` — Cloudflare Worker, MCP endpoint, application API, and D1 migrations.
- `apps/dashboard/` — React/Vite dashboard and browser-based document extraction.
- `docs/DEPLOYMENT.md` — step-by-step setup and deployment guide.

## Quick start

For the complete walkthrough, see the [Cloudflare deployment guide](docs/DEPLOYMENT.md).

1. Create a Cloudflare D1 database and private R2 bucket.
2. Add your own D1 database ID to `apps/worker/wrangler.toml`.
3. Configure the three Worker secrets.
4. Install dependencies and apply the D1 migration.
5. Build and deploy the Worker and dashboard.
6. Open the dashboard and connect your MCP client to the `/mcp` endpoint.

## Security

- Keep the R2 bucket private.
- Store credentials as encrypted Worker secrets. Never place them in source control or browser assets.
- The dashboard uses an HttpOnly, Secure, SameSite=Strict signed session cookie.
- The MCP endpoint requires an Authorization Bearer token.
- Each person or organization should deploy and manage its own private instance. The current dashboard is for one administrator and does not provide separate user accounts or per-user authorization.
- Consider upload quotas, malware scanning, rate limiting, backups, and audit logging before production use.

## Current limitations

- Search is keyword-based, not semantic.
- OCR for scanned PDFs and images is not included.
- Legacy binary DOC/PPT files must be converted to DOCX/PPTX.
- Browser extraction is limited by the user's available memory and browser performance.
- The dashboard currently limits extracted text to 500,000 characters per document.
- Test retrieval quality with Urdu and other non-Latin scripts before relying on large multilingual collections.
- Cloudflare Free plan quotas apply. Monitor D1 storage and read/write usage and R2 storage and operation counts.
