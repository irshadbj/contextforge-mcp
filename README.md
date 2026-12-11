# ContextForge MCP

ContextForge is a source-grounded study knowledge library for AI assistants. It stores original study files, extracts text with page/slide provenance, creates embeddings, and exposes hybrid retrieval through the Model Context Protocol (MCP).

## Cloudflare-only architecture

ContextForge runs entirely on Cloudflare:

- **Workers** — dashboard/API hosting and authenticated Streamable HTTP MCP endpoint.
- **D1** — relational metadata, collections, document status, extracted chunks, and FTS5 full-text search.
- **R2** — private storage for original PDFs, presentations, documents, spreadsheets, and text files.
- **Vectorize** — semantic vector index (768 dimensions, cosine distance).
- **Workers AI** — embeddings using `@cf/baai/bge-base-en-v1.5`.
- **Queues** — background document indexing with retries and a dead-letter queue.

Vercel and Supabase are not runtime dependencies. The dashboard is a static React/Vite application served by the same Cloudflare Worker as the API and MCP endpoint.

## Supported materials

| Format | Extraction |
|---|---|
| PDF | Page-level text and page references |
| PPTX | Slide text and slide references |
| DOCX | Document text |
| XLSX / XLS / CSV | Worksheet/table text |
| TXT / Markdown | Plain text |
| HTML | Main text extraction |
| DOC / PPT legacy | Convert to DOCX / PPTX first |
| Scanned PDFs and images | OCR integration required; not yet configured |

Original files remain private in R2. Extracted chunks and embeddings are indexed in D1 and Vectorize. Re-indexing uses a new job identifier; the document's active index switches only after the new vectors and chunks have been written.

## MCP tools

- `search_knowledge` — hybrid semantic + keyword retrieval.
- `get_study_context` — source-grounded context pack with page/slide citations.
- `list_knowledge_documents` — list study materials and indexing status.
- `get_document` — inspect document metadata.
- `list_collections` — list study-material collections.
- `process_document` — enqueue document extraction, chunking, and embedding.

## Repository layout

- `apps/worker` — Cloudflare Worker, MCP endpoint, API, queue consumer, D1 migrations, and R2/Vectorize/AI bindings.
- `apps/dashboard` — static React/Vite dashboard built into the Worker assets directory.
- `docs/DEPLOYMENT.md` — Cloudflare-only setup and deployment guide.

## Quick start

1. Create the Cloudflare resources described in [Deployment Guide](docs/DEPLOYMENT.md).
2. Set the D1 database ID in `apps/worker/wrangler.toml`.
3. Configure Worker secrets: `ADMIN_API_KEY`, `DASHBOARD_PASSWORD`, and `SESSION_SECRET`.
4. Run `pnpm install`.
5. Run `pnpm db:remote` to apply D1 migrations.
6. Run `pnpm run deploy` to build the dashboard and deploy the Worker.
7. Open the Worker URL for the dashboard and configure MCP clients with `/mcp` and the Bearer admin key.

## Security

- Keep the R2 bucket private.
- Store secrets using Cloudflare Worker secrets, never in source control or browser bundles.
- The dashboard uses an HttpOnly, Secure, SameSite=Strict signed session cookie.
- The MCP endpoint requires an Authorization Bearer token.
- The initial deployment is single-admin. Add user identities, ownership columns, and per-user authorization before multi-user access.
- Configure upload quotas, malware scanning, rate limits, backups, and audit logging before production use.

## Current limitations

- OCR for scanned PDFs and images is not yet configured.
- Legacy binary DOC/PPT files must be converted to DOCX/PPTX.
- The current embedding model is English-focused; benchmark multilingual models before indexing substantial Urdu or other non-English material.
- Vectorize is a separate index from D1. The Worker reconciles vector hits against D1's active document index to prevent stale re-index results.
- Queue processing is asynchronous; the dashboard should be refreshed to see the final indexing status.
