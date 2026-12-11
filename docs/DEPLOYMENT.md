# Deployment guide

This is the initial deployment baseline. The dashboard and MCP service are separate applications.

## 1. Supabase database

1. Create a Supabase project.
2. Open **SQL Editor** and run `database/schema.sql`.
3. Copy the project URL and service-role key. Keep the service-role key private.

The schema enables pgvector and PostgreSQL full-text search. The initial search RPC uses full-text search; the vector column is reserved for the embedding pipeline.

## 2. Cloudflare R2

1. Create a private R2 bucket named `contextforge-materials`.
2. Do not enable public bucket access.
3. The Worker accesses the bucket through its `MATERIALS` binding.

## 3. Cloudflare Worker

Install dependencies from the repository root:

```bash
corepack enable
pnpm install
```

From `apps/worker`, set secrets:

```bash
pnpm exec wrangler secret put SUPABASE_URL
pnpm exec wrangler secret put SUPABASE_SERVICE_ROLE_KEY
pnpm exec wrangler secret put ADMIN_API_KEY
```

Use a long random value for `ADMIN_API_KEY`. Do not put it in frontend variables.

Deploy:

```bash
pnpm deploy:worker
```

Health check: `https://YOUR-WORKER.workers.dev/health`

MCP endpoint: `https://YOUR-WORKER.workers.dev/mcp`

Protected upload endpoint: `https://YOUR-WORKER.workers.dev/api/upload` (multipart form field `file`, optional `collection`, Authorization: Bearer ADMIN_API_KEY).

The upload endpoint currently accepts PDF, PPT/PPTX, DOC/DOCX, TXT, MD, HTML, CSV, XLS/XLSX, JPG/JPEG, and PNG files up to 25 MB by default. It stores the original file in R2 and inserts a document record. Extraction and indexing are not yet implemented; documents remain in `uploaded` state until the ingestion pipeline is added.

## 4. Vercel dashboard

Create a Vercel project connected to this GitHub repository. Set the Root Directory to `apps/dashboard`.

Set this environment variable:

- `NEXT_PUBLIC_MCP_URL` = the Worker MCP endpoint, including `/mcp`.

Build command: `npm run build` (or allow framework detection).

The dashboard is currently a read-only product/connection overview. The secure upload UI will be added after a user-authentication model is selected; do not expose the Worker admin key to the browser.

## 5. MCP client example

For a client that supports Streamable HTTP, configure the server URL as:

```text
https://YOUR-WORKER.workers.dev/mcp
```

The initial tools are:
- `search_knowledge`
- `list_knowledge_documents`
- `get_document`
- `get_study_context`
- `list_collections`

## 6. Required next stages

1. Add a server-side document ingestion service (PDF/PPTX/DOCX parsing, OCR for scans, chunking, page/slide provenance).
2. Add an embedding provider and populate the vector column; switch retrieval to hybrid full-text + vector ranking.
3. Add authenticated users, document ownership, and owner-scoped RLS policies.
4. Add a dashboard upload flow that sends files through a server-side route; never expose `ADMIN_API_KEY` or the Supabase service-role key to the browser.
5. Add tests, rate limits, upload quotas, retention controls, and audit logs.
