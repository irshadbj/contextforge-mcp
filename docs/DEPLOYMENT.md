# Cloudflare-only deployment guide

This deployment uses Cloudflare Workers, D1, R2, Vectorize, Workers AI, and Queues. It does not require Vercel or Supabase.

## 1. Create Cloudflare resources

Use the Cloudflare dashboard or Wrangler. The resource names must match `apps/worker/wrangler.toml`.

### D1 database

Create a D1 database named `contextforge-db`. Copy its database ID into:

`apps/worker/wrangler.toml`

Replace:

```toml
database_id = "REPLACE_WITH_D1_DATABASE_ID"
```

with the real ID. Do not commit account credentials or API tokens.

### R2 bucket

Create a private R2 bucket named `contextforge-materials`. Keep public access disabled. The Worker uses the `MATERIALS` binding; no S3 access keys are needed by the application.

### Vectorize index

Create an index named `contextforge-vectors` with:

- Dimensions: **768**
- Distance metric: **cosine**

This matches Workers AI model `@cf/baai/bge-base-en-v1.5`. Vector index dimensions and metric are fixed when the index is created.

### Queues

Create these queues:

- `contextforge-ingestion`
- `contextforge-ingestion-dlq`

The Worker configuration declares the producer, consumer, retries, and dead-letter queue.

### Workers AI

Enable Workers AI on the account. The Worker binds it as `AI` and uses `@cf/baai/bge-base-en-v1.5` to generate 768-dimensional embeddings.

## 2. Configure secrets

In Cloudflare Dashboard → Workers & Pages → contextforge → Settings → Variables and Secrets, add these as **secrets**:

| Secret | Purpose |
|---|---|
| `ADMIN_API_KEY` | Bearer credential for MCP clients |
| `DASHBOARD_PASSWORD` | Password for the private study dashboard |
| `SESSION_SECRET` | Independent random secret used to sign dashboard sessions |

Use separate, long random values for all three. Do not put secrets in `[vars]` or commit them.

For local development, copy `apps/worker/.dev.vars.example` to `apps/worker/.dev.vars` and replace the values.

## 3. Install and migrate the database

From the repository root:

```bash
corepack enable
pnpm install
pnpm db:remote
```

The migration creates:

- `collections`
- `documents`
- `knowledge_chunks`
- `knowledge_chunks_fts` (SQLite FTS5)
- `ingestion_jobs`

The initial `Unsorted` collection is inserted automatically.

## 4. Build and deploy

From the repository root:

```bash
pnpm run deploy
```

This builds the React/Vite dashboard into `apps/worker/dist`, then deploys the Worker and its static assets.

For local testing:

```bash
pnpm build:dashboard
pnpm --dir apps/worker dev
```

The dashboard and API share the same origin; no Vercel proxy or second hosting project is required.

## 5. Verify

Replace the hostname with the deployed Worker URL.

- Dashboard: `https://YOUR-WORKER.workers.dev/`
- Health: `https://YOUR-WORKER.workers.dev/health`
- MCP: `https://YOUR-WORKER.workers.dev/mcp`

The health endpoint should return JSON with `status: "ok"` and `platform: "cloudflare"`.

Sign in to the dashboard using `DASHBOARD_PASSWORD`. Upload a supported file, choose a collection, and select **Index now**. The upload stores the original file in private R2 and creates its D1 metadata record. The index action adds a message to the ingestion queue. Refresh the library to see `queued`, `processing`, `indexed`, or `failed`.

## 6. Configure an MCP client

Use the Worker MCP endpoint:

`https://YOUR-WORKER.workers.dev/mcp`

Configure HTTP Streamable transport and the header:

`Authorization: Bearer YOUR_ADMIN_API_KEY`

Available tools:

- `search_knowledge`
- `get_study_context`
- `list_knowledge_documents`
- `get_document`
- `list_collections`
- `process_document`

## 7. Limits and operational notes

- Upload limit defaults to 25 MB and can be changed with `MAX_UPLOAD_MB`.
- Queue messages are retried; repeated failures go to `contextforge-ingestion-dlq`.
- Scanned PDFs and image files currently require OCR; they are not falsely marked indexed.
- Legacy `.doc` and `.ppt` files require conversion to modern Office formats.
- D1 stores metadata and extracted text; R2 stores original files; Vectorize stores vectors. Do not store binary documents in D1.
- Back up D1 and R2 separately. Vectorize can be rebuilt from indexed source material.
- This is a single-admin deployment. Do not expose it to multiple users without implementing identity, ownership, and per-user authorization.
- Vectorize is a paid Workers feature. Review current Cloudflare usage and pricing before enabling production workloads.
