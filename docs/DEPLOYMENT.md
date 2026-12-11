# Deploy ContextForge on Cloudflare

This guide walks you through setting up your own ContextForge instance. You do not need to be an experienced developer, but you will need a Cloudflare account, a computer with Node.js 20.19 or newer, and pnpm.

ContextForge runs on Cloudflare Workers, D1, R2, Vectorize, Workers AI, and Queues. Your dashboard, API, and MCP endpoint are served by one Worker.

## Before you start

1. Create or sign in to your Cloudflare account.
2. Install Node.js 20.19 or newer.
3. Enable pnpm with `corepack enable`.
4. Download or clone this repository to your computer.

All resource names below are used by the project configuration. Keep them exactly as written unless you also update `apps/worker/wrangler.toml`.

## 1. Create the Cloudflare resources

Open the [Cloudflare dashboard](https://dash.cloudflare.com/) and create the following resources.

### D1 database

1. Open **Workers & Pages → D1 SQL Database**.
2. Create a database named `contextforge-db`.
3. Copy its database ID.
4. Open `apps/worker/wrangler.toml` in the repository.
5. Replace `REPLACE_WITH_D1_DATABASE_ID` with the database ID you copied.

The database stores collections, document details, extracted text, indexing jobs, and full-text search data.

### R2 bucket

1. Open **R2 Object Storage**.
2. Create a bucket named `contextforge-materials`.
3. Keep the bucket private. Do not enable public access.

R2 stores the original files you upload. The Worker accesses it through its configured binding, so you do not need to create S3 access keys.

### Vectorize index

1. Open **Workers AI → Vectorize** (or **Storage & databases → Vectorize**, depending on your dashboard layout).
2. Create an index named `contextforge-vectors`.
3. Set the dimensions to **768**.
4. Set the distance metric to **Cosine**.

These settings must match the embedding model used by ContextForge.

### Queues

Open **Workers & Pages → Queues** and create these two queues:

- `contextforge-ingestion`
- `contextforge-ingestion-dlq`

The first queue handles document indexing. The second receives messages that fail repeatedly.

### Workers AI

Make sure Workers AI is available for your Cloudflare account. ContextForge uses the model `@cf/baai/bge-base-en-v1.5` to create 768-dimensional embeddings.

## 2. Set the secret values

ContextForge needs three secrets:

| Name | What it is used for |
|---|---|
| `ADMIN_API_KEY` | Authenticates MCP clients that connect to your knowledge library. |
| `DASHBOARD_PASSWORD` | Password used to sign in to the web dashboard. |
| `SESSION_SECRET` | Signs the dashboard's login session. Use a separate value from the other two. |

Generate three different, long, random values. Do not reuse your Cloudflare password or another account password.

### Option A — Add secrets in the Cloudflare dashboard

1. Open **Workers & Pages** and select the Worker named `contextforge`. If it has not been deployed yet, you can add the secrets after the first deployment.
2. Open **Settings → Variables and Secrets**.
3. Select **Add** and choose the **Secret** type.
4. Add each of the three names above with its own generated value.
5. Select **Deploy** to apply the changes.

Make sure you choose **Secret**, not a plain-text variable.

### Option B — Paste an environment file and upload all three secrets together

Create a file named `.dev.vars` inside `apps/worker`. Paste this template into it, then replace every placeholder with a different, strong random value:

```dotenv
ADMIN_API_KEY="REPLACE_WITH_A_LONG_RANDOM_API_KEY"
DASHBOARD_PASSWORD="REPLACE_WITH_A_STRONG_DASHBOARD_PASSWORD"
SESSION_SECRET="REPLACE_WITH_A_DIFFERENT_LONG_RANDOM_SECRET"
```

From the repository root, run:

```bash
pnpm --dir apps/worker exec wrangler secret bulk .dev.vars
```

This uploads the values as encrypted Worker secrets. If you use this method for production, keep the file in a safe place and delete it from your computer when you no longer need it. Never commit it to Git.

For local development, the same `.dev.vars` file is read automatically by Wrangler. The repository includes `apps/worker/.dev.vars.example` as a reference template.

## 3. Install the project and create the database tables

Open a terminal in the repository's root folder and run:

```bash
corepack enable
pnpm install
pnpm db:remote
```

The database command applies the project's D1 migrations. It creates the tables and full-text search index ContextForge needs. It also creates the initial `Unsorted` collection.

If the command reports that the D1 database cannot be found, check that the database ID in `apps/worker/wrangler.toml` is correct and that you are signed in to the intended Cloudflare account.

## 4. Deploy ContextForge

From the repository root, run:

```bash
pnpm run deploy
```

This command builds the web dashboard and deploys the Worker with its dashboard assets, API, and MCP endpoint.

When deployment finishes, Cloudflare displays your Worker URL. It will look similar to:

`https://contextforge.YOUR-SUBDOMAIN.workers.dev`

## 5. Open the dashboard and upload study materials

Open your Worker URL in a browser. Sign in with the value you set for `DASHBOARD_PASSWORD`.

Upload a supported file, choose a collection, and select **Index now**. The original file is stored privately in R2. ContextForge then sends an indexing job to the queue, extracts the text, creates embeddings, and updates the search index.

Indexing happens in the background. Refresh the document list to check its status:

- `uploaded` — the file has been saved but not indexed yet.
- `queued` — indexing is waiting to start.
- `processing` — the file is being extracted and indexed.
- `indexed` — the file is ready to search.
- `failed` — indexing did not complete; check the displayed error.

### Supported file types

| File type | What ContextForge extracts |
|---|---|
| PDF | Text with page references |
| PPTX | Text with slide references |
| DOCX | Document text |
| XLSX, XLS, CSV | Worksheet and table text |
| TXT, Markdown | Plain text |
| HTML | Main page text |

Older `.doc` and `.ppt` files must be converted to DOCX or PPTX first. Scanned PDFs and image files need OCR; OCR is not included in the current version.

## 6. Connect an MCP client

Use this MCP endpoint:

```text
https://YOUR-WORKER.workers.dev/mcp
```

Configure your MCP client with:

- **Transport:** Streamable HTTP
- **Server URL:** `https://YOUR-WORKER.workers.dev/mcp`
- **HTTP header:** `Authorization: Bearer YOUR_ADMIN_API_KEY`

Replace the example URL and key with the values from your deployment.

ContextForge provides these MCP tools:

- `search_knowledge` — search indexed materials using semantic and keyword retrieval.
- `get_study_context` — retrieve relevant passages with page or slide citations.
- `list_knowledge_documents` — list uploaded materials and their indexing status.
- `get_document` — inspect a document's details.
- `list_collections` — list study-material collections.
- `process_document` — request indexing for an uploaded document.

## 7. Check that the service is working

Open these addresses, replacing the example hostname with your Worker URL:

| Address | Expected result |
|---|---|
| `https://YOUR-WORKER.workers.dev/` | ContextForge dashboard |
| `https://YOUR-WORKER.workers.dev/health` | JSON response showing `status: "ok"` |
| `https://YOUR-WORKER.workers.dev/mcp` | MCP endpoint; requests without the Bearer key are rejected |

For a final test, upload a small PDF or presentation, wait until its status becomes `indexed`, then ask your MCP client a question that can be answered from that file. Check that the answer includes the correct page or slide reference.

## 8. Important security and operating notes

- Keep your R2 bucket private.
- Never publish `ADMIN_API_KEY`, `DASHBOARD_PASSWORD`, or `SESSION_SECRET`.
- Do not commit `.dev.vars`, `.env`, or any file containing real credentials.
- The current dashboard is designed for one administrator. Each person or organization should deploy and manage its own private instance. It is not a shared multi-user service; do not give several people the same administrator credentials.
- Set appropriate upload limits, backups, monitoring, and rate limits before relying on the service for important material.
- D1 stores metadata and extracted text, R2 stores original files, and Vectorize stores embeddings. Back up D1 and R2 separately. You can rebuild the vector index from the original study files.
- Vectorize and the configured queue CPU allowance may require a paid Cloudflare plan. Review Cloudflare's current plan limits and usage charges before deploying a production workload.
- The current embedding model is English-focused. Test retrieval quality before indexing large collections of Urdu or other non-English material.
