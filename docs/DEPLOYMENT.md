# Deploy ContextForge with Cloudflare Workers Builds

This guide deploys your own private ContextForge study library from GitHub using Cloudflare Workers Builds. After the initial setup, pushes to your production branch can automatically build and deploy the application.

ContextForge uses Cloudflare Workers and D1. It is designed for the Cloudflare Free plan within the applicable account quotas.

## What you are deploying

- **Workers** serves the dashboard, application API, and MCP endpoint.
- **D1** stores collections, document metadata, extracted text passages, and the FTS5 search index.
- **Workers Builds** connects your GitHub repository to Cloudflare and handles automatic builds and deployments.

Document extraction takes place in each user's browser. Original files are not uploaded. Extracted text, document metadata, and compressed image previews are sent to the Worker and stored in D1 as part of the document content record. Search uses D1 FTS5 keyword matching, not vector or semantic search.

## 1. Create the D1 database

1. Sign in to the [Cloudflare dashboard](https://dash.cloudflare.com/).
2. Open **Workers & Pages → D1 SQL Database**.
3. Create a database named `contextforge-db`.
4. Copy its database ID.
5. Keep the ID private. Do not commit your personal database ID to this public repository.

The repository keeps a placeholder in `apps/worker/wrangler.toml` so personal database IDs are not committed to public source control. During deployment, a small preparation script reads the `D1_DATABASE_ID` build variable and inserts it into the temporary build copy of the configuration. The value is not written back to GitHub.

The Worker name in the Cloudflare dashboard must be `contextforge`, matching the `name` in `apps/worker/wrangler.toml`.

## 2. Connect GitHub using Workers Builds

1. In Cloudflare, open **Workers & Pages**.
2. Select **Create application**, then choose **GitHub**. If you already created the Worker, open it instead.
3. Authorize Cloudflare to access GitHub if prompted.
4. Select the repository `irshadbj/contextforge-mcp` (or your own fork).
5. Select the production branch `main`.
6. Configure the build settings exactly as shown below.

| Setting | Value |
|---|---|
| Worker name | `contextforge` |
| Root directory | `.` (repository root) |
| Production branch | `main` |
| Build command | Leave empty |
| Deploy command | `pnpm run deploy` |
| Preview builds | Disabled initially |

In the same Workers Builds settings, add this **build variable** under **Build variables and secrets**:

| Name | Value |
|---|---|
| `D1_DATABASE_ID` | The database ID copied from your `contextforge-db` D1 database |

This is a build-time configuration value, not a Worker runtime secret. It is available to the deployment script only while the build runs. Do not put it in the public repository.

**Important:** Do not use the default `npx wrangler deploy` command. This is a pnpm workspace. Wrangler is installed in `apps/worker`, and the root `pnpm run deploy` script first builds the dashboard and then deploys the Worker from the correct workspace.

7. Save the configuration and start the first deployment.
8. Wait for the build and deployment to complete. Cloudflare will provide a `workers.dev` URL for the Worker.

Workers Builds installs the project's dependencies and runs the configured deployment command. The root deployment script injects the D1 ID from the build variable, builds the dashboard, and then invokes the Wrangler version declared in the Worker workspace.

## 3. Apply all D1 migrations in order, including `0004_google_drive.sql`

Before using the application, create its database tables.

1. In the Cloudflare dashboard, open **D1 SQL Database** and select `contextforge-db`.
2. Open the database's **Console**.
3. Open `apps/worker/migrations/0001_initial.sql` in the GitHub repository, copy the complete SQL contents into the D1 Console, and execute it.
4. Repeat with `apps/worker/migrations/0002_oauth.sql` to create the OAuth client, authorization-code, and token tables.
5. Run `apps/worker/migrations/0003_checksums.sql` to add unique SHA-256 document checksums and persist OAuth permission scopes.
6. Run `apps/worker/migrations/0004_google_drive.sql` to create the optional Google Drive connection, selected-source, and sync-state tables.\n7. Run `apps/worker/migrations/0005_presentations.sql` to create the presentation library tables.\n8. Run `apps/worker/migrations/0006_dashboard_settings.sql` to create encrypted dashboard-managed settings storage.\n9. Confirm that all library, OAuth, Google Drive, presentation, and `app_settings` tables exist.

Apply every migration in numerical order. Do not skip a migration or execute a later migration before its prerequisites.

## 4. Add the Worker secrets

After the first successful deployment:

1. Open **Workers & Pages → contextforge**.
2. Select **Settings → Variables and Secrets**.
3. Add each of the following as a **Secret**, not a plain-text variable.

| Secret name | Purpose |
|---|---|
| `ADMIN_API_KEY` | Bearer token used by MCP clients. |
| `DASHBOARD_PASSWORD` | Password used to sign in to the dashboard. |
| `SESSION_SECRET` | Secret used to sign dashboard login sessions. |
| `GOOGLE_CLIENT_ID` | Google OAuth web client ID (optional until Drive is enabled). |
| `GOOGLE_CLIENT_SECRET` | Google OAuth web client secret. |
| `GOOGLE_API_KEY` | Google Picker API key restricted to your deployment origin. |
| `GOOGLE_TOKEN_ENCRYPTION_KEY` | Base64-encoded 32-byte key used to encrypt Google tokens in D1. |

Also add this non-secret Worker variable under **Settings → Variables and Secrets**:

| Variable name | Value |
|---|---|
| `GOOGLE_CLOUD_PROJECT_NUMBER` | Numeric project number from Google Cloud Console → Project info. |

### Initial setup values and security warning

For a first-time local/test deployment, use the following guidance:

| Secret | Initial value guidance |
|---|---|
| `ADMIN_API_KEY` | Generate a unique random value for this deployment. There is no shared or safe built-in default. |
| `DASHBOARD_PASSWORD` | Set a strong, unique password. Do not use `admin` for a public dashboard; change the password from Dashboard → Settings after initial sign-in if you used a temporary value. |
| `SESSION_SECRET` | Generate a separate unique random value for this deployment. There is no shared or safe built-in default. |

Do not publish real API keys or session secrets in this guide, README, source code, screenshots, or Git history. The values supplied in setup discussions are credentials, not application defaults; if they have been shared in chat or another potentially accessible place, replace them with newly generated values before relying on the deployment.

Generate different values for `ADMIN_API_KEY` and `SESSION_SECRET`; do not reuse your Cloudflare password or another account password. Save the secrets and deploy the updated Worker if Cloudflare requests it.

These are **runtime Worker secrets**. They belong under the Worker’s **Variables and Secrets** settings, not under Workers Builds' build-time variables.

## 5. Open and sign in to the dashboard\n\nAfter sign-in, use **Settings** to change the dashboard password, update the MCP admin API key, set the application name and upload limit, and configure Google Drive. The dashboard password is stored as a salted hash; other dashboard-managed secrets are encrypted in D1. `SESSION_SECRET` remains a Cloudflare Worker secret and must not be rotated after saving encrypted settings unless you are prepared to reconfigure them.

1. Open the `workers.dev` URL shown by Cloudflare.
2. Sign in using the value you set for `DASHBOARD_PASSWORD`.
3. Choose a PDF, PPTX, DOCX, XLSX, XLS, CSV, TXT, Markdown, HTML, JPG, JPEG, PNG, WEBP, or GIF file.
4. Choose a collection and select **Extract and index**.
5. Keep the browser tab open until extraction and indexing finish.

The browser extracts text, runs supported OCR, and compresses supported images locally, then sends extracted passages, OCR text, compressed image data, document details, and page/slide metadata to the Worker. The original file remains on the user's device. Keep a separate backup of every original file; ContextForge cannot restore or download original files.

Current limits:
- Original file size: 50 MB by default (adjustable up to 100 MB in Dashboard → Settings).
- Extracted text and OCR: up to 1,000,000 characters per document.
- Browser-based English OCR processes supported embedded images (up to 60 images per file); standalone images and scanned PDFs may require suitable image extraction or OCR support. Embedded images are also stored as compressed visual previews.
- Legacy DOC/PPT files must be converted to DOCX/PPTX.

## 6. Configure optional Google Drive access

Follow [Google Drive integration](GOOGLE_DRIVE.md) only when you are ready to enable Drive. Google Drive is optional: if its five configuration values are absent or incomplete, the Drive panel remains disabled and the scheduled job exits without querying Drive tables. Local upload, indexing, and MCP search continue to work. Apply migration `0004_google_drive.sql` before enabling Drive. The dashboard then offers selected-file/folder selection. The six-hour Cron Trigger checks the Drive Changes API and marks changed sources as stale; refresh/re-index the marked items from the dashboard. The scheduled check does not run browser-based PDF/Office extraction while the browser is closed.

## 7. Connect an MCP client

Use this endpoint:

```text
https://YOUR-WORKER.workers.dev/mcp
```

**For clients that support OAuth 2.1:** enter the MCP URL and follow the browser authorization flow. ContextForge supports Dynamic Client Registration, Authorization Code with PKCE (S256), and read-only scope `contextforge.read`. The authorization page uses the dashboard password and requires explicit approval. Access tokens are bound to this MCP resource and expire after 30 days.

**For clients that use a manually configured bearer token:**

- **Transport:** Streamable HTTP
- **Server URL:** `https://YOUR-WORKER.workers.dev/mcp`
- **HTTP header:** `Authorization: Bearer YOUR_ADMIN_API_KEY`

The original static bearer-token method remains supported. Do not remove or expose the authentication requirement.

Available MCP tools:
- `search_knowledge` — full-text keyword search.
- `get_study_context` — retrieve passages with page or slide citations.
- `list_knowledge_documents` — list documents and their indexing status.
- `get_document` — inspect document metadata.
- `list_collections` — list collections.
- `process_document` — re-index a document from its saved extracted text.

## 8. Verify the deployment

| Address | Expected result |
|---|---|
| `https://YOUR-WORKER.workers.dev/` | ContextForge dashboard |
| `https://YOUR-WORKER.workers.dev/health` | JSON status response |
| `https://YOUR-WORKER.workers.dev/mcp` | Unauthorized response without a Bearer token, with an OAuth protected-resource discovery challenge |
| `https://YOUR-WORKER.workers.dev/.well-known/oauth-authorization-server` | OAuth authorization-server metadata |
| `https://YOUR-WORKER.workers.dev/.well-known/oauth-protected-resource/mcp` | MCP protected-resource metadata |

Upload a small text-based PDF or presentation. Wait for its status to become `indexed`, then ask your MCP client a question using words found in that document. Confirm that the retrieved passages include the correct page or slide citations.

## 9. Automatic updates

After Workers Builds is connected, pushes to `main` trigger the configured production build and deployment. Check the build log in **Workers & Pages → contextforge → Builds** if a deployment fails.

Do not commit database IDs, API keys, passwords, session secrets, `.dev.vars`, or other private deployment configuration to the public repository.

## 10. Security, limits, and backups

- Each deployment is a private, single-administrator instance. Do not share administrator credentials.
- Search is keyword-based, not semantic.
- OCR for scanned PDFs and images is not included. Compressed images are stored in D1 within the extracted-content JSON, with a maximum of 150 KB per image and 1.7 MB of image data per document. Large image-heavy documents may exceed this limit; reduce image count or source resolution and retry.
- Browser extraction depends on the user's available memory and browser performance.
- Test Urdu and other non-Latin scripts with your own materials before relying on large multilingual collections.
- Cloudflare Free quotas are limited. Review current [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/); usage beyond included allowances may incur charges.
- Back up D1 and keep separate copies of original study files on your own devices.
