# ContextForge MCP

ContextForge is a private, source-grounded study library for AI assistants. Upload your study materials, let ContextForge extract and index their contents, and retrieve relevant passages with page or slide references through the Model Context Protocol (MCP).

## What it does

- Stores original study files in a private object-storage bucket.
- Extracts text from PDFs, presentations, word-processing files, spreadsheets, and text documents.
- Preserves page and slide locations where the source format provides them.
- Combines semantic retrieval with full-text search.
- Provides a web dashboard for uploading, organizing, and indexing materials.
- Exposes the library to compatible AI assistants through an authenticated MCP endpoint.

## Architecture

ContextForge runs on Cloudflare:

- **Workers** — serves the dashboard, application API, and Streamable HTTP MCP endpoint.
- **D1** — stores collections, document metadata, extracted text chunks, indexing jobs, and full-text search data.
- **R2** — privately stores original study files.
- **Vectorize** — provides semantic vector search.
- **Workers AI** — creates embeddings with `@cf/baai/bge-base-en-v1.5`.
- **Queues** — processes document indexing in the background and retries failed jobs.

The dashboard is a React/Vite application served by the same Worker as the API and MCP endpoint.

## Supported materials

| Format | Extraction |
|---|---|
| PDF | Page-level text and page references |
| PPTX | Slide text and slide references |
| DOCX | Document text |
| XLSX / XLS / CSV | Worksheet and table text |
| TXT / Markdown | Plain text |
| HTML | Main text extraction |
| DOC / PPT (legacy) | Convert to DOCX / PPTX first |
| Scanned PDFs and images | OCR integration required; not yet included |

Original files remain private in R2. Extracted chunks are stored in D1 and their embeddings are stored in Vectorize. When a document is re-indexed, the new index is activated only after its chunks and vectors have been written successfully.

## MCP tools

- `search_knowledge` — hybrid semantic and keyword search.
- `get_study_context` — retrieves source-grounded passages with page or slide citations.
- `list_knowledge_documents` — lists study materials and indexing status.
- `get_document` — returns document metadata.
- `list_collections` — lists study-material collections.
- `process_document` — queues a document for extraction and indexing.

## Repository layout

- `apps/worker/` — Cloudflare Worker, MCP endpoint, application API, queue consumer, D1 migrations, and Cloudflare bindings.
- `apps/dashboard/` — React/Vite dashboard, built and served as Worker assets.
- `docs/DEPLOYMENT.md` — step-by-step setup and deployment guide.

## Quick start

For a complete walkthrough, including Cloudflare resource creation, secret configuration, deployment, and MCP client setup, follow the [Deployment Guide](docs/DEPLOYMENT.md).

At a high level:

1. Create the Cloudflare resources listed in the deployment guide.
2. Add your D1 database ID to `apps/worker/wrangler.toml`.
3. Configure `ADMIN_API_KEY`, `DASHBOARD_PASSWORD`, and `SESSION_SECRET` as Worker secrets.
4. Install dependencies with `pnpm install`.
5. Apply the D1 migrations with `pnpm db:remote`.
6. Build and deploy with `pnpm run deploy`.
7. Open your Worker URL and connect your MCP client to its `/mcp` endpoint.

## Security

- Keep the R2 bucket private.
- Store credentials as encrypted Worker secrets. Never place them in source control or browser assets.
- The dashboard uses an HttpOnly, Secure, SameSite=Strict signed session cookie.
- The MCP endpoint requires an Authorization Bearer token.
- The current dashboard is intended for one administrator per deployment. It does not yet provide separate user accounts, ownership, or per-user authorization.
- Before production use, consider upload quotas, malware scanning, rate limiting, backups, and audit logging.

## Current limitations

- OCR for scanned PDFs and images is not included.
- Legacy binary DOC/PPT files must be converted to DOCX/PPTX.
- The current embedding model is English-focused; evaluate multilingual retrieval before using large Urdu or other non-English collections.
- Queue processing is asynchronous, so the dashboard may need to be refreshed to show the final indexing status.
