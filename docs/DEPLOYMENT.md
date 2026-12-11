# Deployment guide

ContextForge uses a split architecture:

- **Cloudflare Worker** — authenticated Streamable HTTP MCP endpoint and R2 upload endpoint.
- **Cloudflare R2** — private source-file storage.
- **Supabase PostgreSQL + pgvector** — document metadata, extracted chunks, full-text indexes, and embeddings.
- **Vercel / Next.js Node runtime** — document parsing and embedding pipeline.

## 1. Supabase database

1. Create a Supabase project.
2. Open **SQL Editor** and run `database/schema.sql`.
3. If you already ran an earlier version of the schema, run `database/migrations/002_hybrid_search.sql` and then `database/migrations/003_atomic_chunk_replacement.sql`. If you are setting up from scratch, the current `database/schema.sql` already includes both migrations.
4. Copy the project URL and service-role key. Keep the service-role key private.

The schema enables pgvector, PostgreSQL full-text search, and a hybrid retrieval function. Embedding dimensions are 1536, matching the default `text-embedding-3-small` model.

## 2. Cloudflare R2

1. Create a private R2 bucket named `contextforge-materials`.
2. Do not enable public bucket access.
3. Create an R2 API token with Object Read & Write permissions scoped to this bucket.
4. Record the Account ID, Access Key ID, and Secret Access Key.
5. The Worker accesses the bucket through its `MATERIALS` binding; the Vercel ingestion service accesses it using the S3-compatible endpoint.

## 3. Deploy the Vercel dashboard and ingestion service

1. Import `irshadbj/contextforge-mcp` into Vercel.
2. Set the Root Directory to `apps/dashboard`.
3. Use the Next.js framework preset and Node.js runtime.
4. Add these server-side environment variables:

| Variable | Value |
|---|---|
| `SUPABASE_URL` | Your Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase service-role key |
| `R2_ACCOUNT_ID` | Cloudflare account ID |
| `R2_ACCESS_KEY_ID` | R2 API access key |
| `R2_SECRET_ACCESS_KEY` | R2 API secret |
| `R2_BUCKET_NAME` | `contextforge-materials` |
| `OPENAI_API_KEY` | API key used for embeddings |
| `EMBEDDING_MODEL` | `text-embedding-3-small` |
| `INGESTION_SECRET` | Long random shared secret |
| `DASHBOARD_PASSWORD` | Strong private dashboard password |
| `WORKER_API_URL` | Worker origin, e.g. `https://contextforge-mcp.example.workers.dev` |
| `WORKER_ADMIN_API_KEY` | Same value as Worker `ADMIN_API_KEY` |
| `APP_BASE_URL` | Optional Vercel origin used by the dashboard's Index Now action; if omitted, Vercel's `VERCEL_URL` is used |

Do not prefix any of these secrets with `NEXT_PUBLIC_`.

The dashboard now includes a password-protected sign-in, a document library, collection field, file upload UI, and an Index Now action for triggering extraction and embeddings. Its server-side API routes proxy uploads to the Worker; the Worker admin key is never sent to the browser. Set `DASHBOARD_PASSWORD`, `WORKER_API_URL`, and `WORKER_ADMIN_API_KEY` before deploying. Sign in at the Vercel site root. The dashboard lists document status from Supabase and uploads files to the Worker.

The ingestion endpoint is `https://YOUR-VERCEL-DOMAIN/api/ingest`. It accepts a JSON body containing `document_id` and requires `Authorization: Bearer INGESTION_SECRET`.

The parser currently handles:
- PDF, with page-number provenance.
- PPTX, with slide-number provenance.
- DOCX, with document-body provenance.
- XLSX, XLS, and CSV, with worksheet provenance.
- TXT, Markdown, and HTML.

Legacy binary DOC/PPT and image-only files require conversion or OCR and are explicitly marked as failed with an explanatory error. OCR is not yet connected. PDF pages with no selectable text are reported as requiring OCR rather than indexed as empty.

The ingestion process retrieves the original file from R2, extracts text, chunks it with overlap, creates 1536-dimensional embeddings, stages the new chunks in Supabase, then atomically replaces the live index in one database transaction. A failed embedding batch leaves the previous indexed chunks intact. The endpoint is synchronous and configured for a 60-second Vercel function duration; very large books may need a background job/queue worker in a later stage.

## 4. Cloudflare Worker

Create a private R2 bucket named `contextforge-materials` and deploy the Worker:

```bash
corepack enable
pnpm install
cd apps/worker
pnpm exec wrangler secret put SUPABASE_URL
pnpm exec wrangler secret put SUPABASE_SERVICE_ROLE_KEY
pnpm exec wrangler secret put ADMIN_API_KEY
pnpm exec wrangler secret put OPENAI_API_KEY
pnpm exec wrangler secret put INGESTION_SECRET
pnpm exec wrangler secret put INGESTION_URL
pnpm deploy
```

When prompted for `INGESTION_URL`, enter the full Vercel URL ending in `/api/ingest`. Use the exact same `INGESTION_SECRET` value configured in Vercel. Use a long random value for `ADMIN_API_KEY`.

The Worker is configured with an R2 binding named `MATERIALS` in `apps/worker/wrangler.toml`.

Health check: `https://YOUR-WORKER.workers.dev/health`

MCP endpoint: `https://YOUR-WORKER.workers.dev/mcp`

Protected upload endpoint: `https://YOUR-WORKER.workers.dev/api/upload` (multipart form field `file`, optional `collection`, Authorization: Bearer ADMIN_API_KEY).

The upload endpoint accepts PDF, PPT/PPTX, DOC/DOCX, TXT, MD, HTML, CSV, XLS/XLSX, JPG/JPEG, and PNG files up to 25 MB by default. It checks basic file signatures and sets MIME metadata from the extension; this is a sanity check, not a malware scanner. It stores the original file in R2 and inserts a document record. Use the MCP `process_document` tool with the returned document UUID to start extraction and indexing.

## 5. MCP tools and protocol

The Worker uses the current `@modelcontextprotocol/server` v2 SDK and Zod 4. Its `createMcpHandler` entry supports the modern 2026 MCP protocol and stateless 2025-era clients. The server checks the configured Bearer admin key before handing requests to the MCP handler.



Configure your MCP client with the Worker URL and the Worker `ADMIN_API_KEY` as a Bearer token.

Initial tools:
- `search_knowledge` — hybrid semantic + keyword search when the embedding key is configured; otherwise full-text search.
- `list_knowledge_documents` — list uploaded and indexed study documents.
- `get_document` — retrieve document metadata.
- `get_study_context` — retrieve a source-grounded context pack with page/slide references.
- `list_collections` — list knowledge collections.
- `process_document` — trigger extraction and embedding for an uploaded document through the protected Vercel ingestion endpoint.


## 6. Upload a study file

After the Worker is deployed, upload from Windows PowerShell using `curl.exe` (replace the URL, key, and local file path):

```powershell
curl.exe -X POST "https://YOUR-WORKER.workers.dev/api/upload" `
  -H "Authorization: Bearer YOUR_ADMIN_API_KEY" `
  -F "file=@C:\Study\lecture.pdf" `
  -F "collection=Anesthesia"
```

The JSON response contains `document.id`. Copy that UUID and call the MCP tool:

```json
{
  "document_id": "UUID-FROM-THE-UPLOAD-RESPONSE"
}
```

Use that JSON as the arguments to `process_document`. After it returns `status: indexed`, call `search_knowledge` or `get_study_context` to retrieve the indexed content.

## 7. Test the ingestion endpoint

After deploying Vercel and configuring its environment variables, test with a document UUID that already exists in the `documents` table:

```bash
curl -X POST "https://YOUR-VERCEL-DOMAIN/api/ingest" \
  -H "Authorization: Bearer YOUR_INGESTION_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"document_id":"YOUR-DOCUMENT-UUID"}'
```

A successful response includes the document ID, indexed status, number of sections, number of chunks, and extracted character count.

## 8. Security and operational notes

- Keep the R2 bucket private.
- Keep the Supabase service-role key, R2 credentials, OpenAI key, Worker admin key, and ingestion secret in server-side secret stores only.
- Do not commit `.env`, `.dev.vars`, API tokens, or study files.
- The initial model is a single-admin deployment. Add per-user authentication, ownership columns, and owner-scoped RLS before allowing multiple users.
- Apply upload quotas, rate limits, file scanning, retention rules, and audit logs before production use.
- OCR and asynchronous queue processing are follow-up features. Do not treat image-only scans as successfully indexed.
