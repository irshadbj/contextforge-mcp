# ContextForge MCP

ContextForge is a source-grounded knowledge service for AI assistants. It stores study materials, indexes extracted passages, and exposes contextual retrieval through the Model Context Protocol (MCP).

## Architecture

- **Cloudflare Worker** — stateless Streamable HTTP MCP endpoint and R2 object storage.
- **Vercel / Next.js** — web dashboard and management interface.
- **Supabase Postgres + pgvector** — document metadata, collections, text chunks, full-text and vector retrieval.
- **Original files** — private Cloudflare R2 bucket; files are never committed to this repository.

## Repository layout

- `apps/worker`: Cloudflare Worker, MCP tools, R2 upload endpoint.
- `apps/dashboard`: Next.js dashboard for connecting to the MCP service and uploading materials.
- `database/schema.sql`: Supabase schema, indexes, RLS, and retrieval RPC.
- `docs/DEPLOYMENT.md`: setup and deployment guide.

## Supported source formats

PDF, PPT, PPTX, DOC, DOCX, TXT, MD, HTML, CSV, XLS, XLSX, JPG, JPEG, and PNG are accepted by the upload endpoint. Uploading stores the original file and creates a document record. Text extraction, chunking, and embedding are the next ingestion stage; until a document is indexed, it will not appear in semantic retrieval.

## Quick start

1. Create a private Cloudflare R2 bucket named `contextforge-materials`.
2. Create a Supabase project and run `database/schema.sql` in its SQL Editor.
3. Configure the Worker secrets and R2 binding as described in [Deployment](docs/DEPLOYMENT.md).
4. Deploy `apps/worker` with Wrangler.
5. Deploy `apps/dashboard` to Vercel with `NEXT_PUBLIC_MCP_URL` pointing to the Worker URL.

## Security

- Keep the R2 bucket private.
- Set `ADMIN_API_KEY` as a Worker secret. Never put it in browser code.
- Use a Supabase service-role key only as a Worker secret.
- Do not commit `.env`, credentials, uploaded study files, or service-role keys.
- The initial upload endpoint is protected by the Worker admin key. Add per-user authentication and ownership policies before opening uploads to multiple users.

## Status

Initial foundation: repository structure, MCP retrieval tools, protected R2 upload endpoint, dashboard shell, and database schema. Document parsing/embedding workers and production user authentication are planned follow-up stages.
