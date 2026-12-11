# ContextForge MCP

ContextForge is a source-grounded study knowledge service for AI assistants. It stores original learning materials, extracts document text with source locations, creates embeddings, and exposes hybrid retrieval through the Model Context Protocol (MCP).

## Architecture

- **Cloudflare Worker** — authenticated MCP endpoint using the current TypeScript SDK v2 and Streamable HTTP.
- **Cloudflare R2** — private storage for original study files.
- **Vercel / Next.js Node runtime** — document extraction, chunking, and embedding ingestion.
- **Supabase Postgres + pgvector** — document metadata, source-aware chunks, full-text search, and vector similarity.
- **OpenAI embeddings API** — default embedding model: `text-embedding-3-small` (1536 dimensions).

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
| Scanned PDFs and images | OCR provider required; not yet configured |

Original files are stored privately in R2. Extracted chunks and embeddings are staged in Supabase, then swapped into the live index atomically. Failed re-indexing preserves the previous index. The upload endpoint checks file signatures instead of trusting extensions or browser-supplied MIME types. Scanned or image-only materials are not falsely marked as indexed.

## MCP tools

- `search_knowledge` — hybrid semantic + keyword retrieval over the current MCP protocol.
- `get_study_context` — source-grounded context pack with citations and page/slide locations.
- `list_knowledge_documents` — list materials and indexing status.
- `get_document` — inspect document metadata.
- `list_collections` — list study-material collections.
- `process_document` — extract, chunk, and embed a previously uploaded document.

## Repository layout

- `apps/worker`: Cloudflare MCP endpoint, R2 upload, and MCP tools.
- `apps/dashboard`: password-protected Next.js study library, upload UI, one-click indexing, server-side Worker proxy, and ingestion API.
- `database/schema.sql`: initial Supabase schema, hybrid search RPC, and atomic chunk-index replacement.
- `database/migrations`: incremental schema updates.
- `docs/DEPLOYMENT.md`: complete environment and deployment guide.

## Quick start

1. Create a private R2 bucket named `contextforge-materials`.
2. Create a Supabase project and run `database/schema.sql` in its SQL Editor.
3. Deploy the Next.js app from `apps/dashboard` to Vercel and configure its server-side environment variables.
4. Deploy `apps/worker` to Cloudflare with the R2 binding and Worker secrets.
5. Configure your MCP client with the Worker `/mcp` endpoint and Bearer admin key.
6. Upload a file through the protected Worker `/api/upload` endpoint, then call MCP tool `process_document` with the returned document UUID.

See [Deployment Guide](docs/DEPLOYMENT.md) for exact steps and environment variables.

## Security

- Keep the R2 bucket private.
- Never expose Supabase service-role keys, R2 credentials, OpenAI keys, Worker admin keys, or ingestion secrets in browser code.
- Do not commit `.env`, `.dev.vars`, credentials, or uploaded study files.
- The current foundation is a single-admin deployment. Add authenticated users and ownership-scoped RLS before multi-user use.

## Current scope and limitations

The ingestion service currently runs synchronously in a Vercel Node function with a 60-second duration. Large textbooks may require background jobs or a queue. OCR, asynchronous ingestion, multi-user authentication, malware scanning, and usage quotas are planned follow-up work. The dashboard upload form is limited to about 4 MB by Vercel request limits; use the Worker upload API for larger files (up to the configured 25 MB).
