# Deploy ContextForge on Cloudflare Free

This guide helps you deploy your own private ContextForge study library using Cloudflare Workers, D1, and R2. The project is designed for Cloudflare's Free plan, subject to the current account quotas and limits.

You will need a Cloudflare account, Node.js 20.19 or newer, pnpm, and a computer on which you can run the deployment commands.

## What you are deploying

- **Workers** serves the dashboard, API, and MCP endpoint.
- **D1** stores document metadata, extracted passages, and the full-text search index.
- **R2** stores original study files in a private bucket.

Document extraction takes place in the browser. ContextForge does not use Vectorize, Workers AI, Queues, or a paid Worker CPU allowance. Search is full-text keyword search, not semantic search.

Cloudflare's Free plan includes quotas rather than unlimited usage. Current allowances and overage policies can change. Review the [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/), and [R2 pricing](https://developers.cloudflare.com/r2/pricing/) before deploying. R2 usage beyond the free allowance may be billable.

## 1. Prepare the project

1. Create or sign in to your Cloudflare account.
2. Install Node.js 20.19 or newer.
3. Enable pnpm with `corepack enable`.
4. Download or clone this repository.
5. Open a terminal in the repository's root folder.

Install dependencies:

```bash
corepack enable
pnpm install
```

## 2. Create a D1 database

1. Open the [Cloudflare dashboard](https://dash.cloudflare.com/).
2. Go to **Workers & Pages → D1 SQL Database**.
3. Create a database named `contextforge-db`.
4. Copy the database ID shown by Cloudflare.
5. Open `apps/worker/wrangler.toml`.
6. Replace only the `REPLACE_WITH_D1_DATABASE_ID` placeholder with your own database ID.

Example configuration:

```toml
[[d1_databases]]
binding = "DB"
database_name = "contextforge-db"
database_id = "YOUR_D1_DATABASE_ID"
migrations_dir = "migrations"
```

Every deployment must use its own D1 database ID. Do not commit your real ID to a public fork; keep deployment-specific configuration private.

D1 stores collections, document records, extracted text, and the FTS5 index.

## 3. Create a private R2 bucket

1. In the Cloudflare dashboard, open **R2 Object Storage**.
2. Create a bucket named `contextforge-materials`.
3. Keep the bucket private. Do not enable public access.

The Worker uses its R2 binding; you do not need to create S3 access keys. Keep an eye on your storage and operation usage so it stays within the included allowance.

## 4. Configure Worker secrets

ContextForge needs three separate secrets:

| Secret | Purpose |
|---|---|
| `ADMIN_API_KEY` | Bearer token used by MCP clients. |
| `DASHBOARD_PASSWORD` | Password used to sign in to the dashboard. |
| `SESSION_SECRET` | Secret used to sign dashboard login sessions. |

Generate three different, long, random values. Do not reuse your Cloudflare password or another account password.

### Option A — Cloudflare dashboard

1. Open **Workers & Pages** and select the Worker named `contextforge` after its first deployment.
2. Open **Settings → Variables and Secrets**.
3. Add each name above as a **Secret** and enter its unique value.
4. Save and deploy the updated Worker.

### Option B — Add all secrets from an environment file

Create `apps/worker/.dev.vars` with this content, replacing every placeholder:

```dotenv
ADMIN_API_KEY="REPLACE_WITH_A_LONG_RANDOM_API_KEY"
DASHBOARD_PASSWORD="REPLACE_WITH_A_STRONG_DASHBOARD_PASSWORD"
SESSION_SECRET="REPLACE_WITH_A_DIFFERENT_LONG_RANDOM_SECRET"
```

Upload the secrets:

```bash
pnpm --dir apps/worker exec wrangler secret bulk .dev.vars
```

Keep `.dev.vars` private. Never commit it. The same file can be used for local development.

## 5. Apply the D1 migration

From the repository root, run:

```bash
pnpm db:remote
```

This creates the collections, document, chunk, and FTS5 tables. If Wrangler cannot find the database, verify that the database ID in `apps/worker/wrangler.toml` belongs to the Cloudflare account you are signed in to.

## 6. Build and deploy

Run:

```bash
pnpm run deploy
```

The command builds the dashboard and deploys it as Worker assets alongside the API and MCP endpoint. Cloudflare will show a URL similar to:

```text
https://contextforge.YOUR-SUBDOMAIN.workers.dev
```

## 7. Upload and index study materials

1. Open your Worker URL in a browser.
2. Sign in with your `DASHBOARD_PASSWORD`.
3. Choose a PDF, PPTX, DOCX, XLSX, XLS, CSV, TXT, Markdown, or HTML file.
4. Choose a collection and select **Upload and index**.
5. Keep the browser tab open until extraction and indexing finish.

The browser extracts the text and sends the extracted passages to the Worker. The original file is stored in private R2; searchable text and citations are stored in D1.

Current limits:
- Original file size: 25 MB.
- Extracted text: 500,000 characters per document.
- Scanned PDFs are not searchable because OCR is not included.
- Legacy DOC/PPT files must be converted to DOCX/PPTX.

Document statuses:
- `uploaded` — original file saved; indexing has not completed.
- `processing` — extracted text is being indexed.
- `indexed` — passages are available for search.
- `failed` — indexing failed; check the error shown in the dashboard.

## 8. Connect an MCP client

Use the endpoint:

```text
https://YOUR-WORKER.workers.dev/mcp
```

Configure your MCP client with:

- **Transport:** Streamable HTTP
- **Server URL:** `https://YOUR-WORKER.workers.dev/mcp`
- **HTTP header:** `Authorization: Bearer YOUR_ADMIN_API_KEY`

Replace the example hostname and key with your deployment's values.

Available MCP tools:
- `search_knowledge` — full-text keyword search.
- `get_study_context` — retrieve passages with page or slide citations.
- `list_knowledge_documents` — list documents and their indexing status.
- `get_document` — inspect one document.
- `list_collections` — list collections.
- `process_document` — re-index a document from its saved extracted text.

## 9. Verify the deployment

| Address | Expected result |
|---|---|
| `https://YOUR-WORKER.workers.dev/` | ContextForge dashboard |
| `https://YOUR-WORKER.workers.dev/health` | JSON status response |
| `https://YOUR-WORKER.workers.dev/mcp` | Unauthorized response without the Bearer token |

Upload a small text-based PDF or presentation, wait for the `indexed` status, and ask your MCP client a question that uses words found in the document. Confirm that the retrieved passages include the correct page or slide citations.

## 10. Security and usage notes

- Keep your R2 bucket private.
- Never publish `ADMIN_API_KEY`, `DASHBOARD_PASSWORD`, or `SESSION_SECRET`.
- Do not commit `.dev.vars`, `.env`, or deployment-specific credentials.
- Each deployment is a private, single-administrator instance. Do not share administrator credentials.
- Search uses exact full-text matching; it does not infer related concepts the way semantic search can.
- Monitor Cloudflare D1 and R2 usage. Free quotas are limited and usage beyond included allowances may incur charges.
- Back up D1 and R2 independently.
