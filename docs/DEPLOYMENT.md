# Deploy ContextForge with Cloudflare Workers Builds

This guide deploys ContextForge using Cloudflare Workers and D1. It is designed for the Cloudflare Free plan within applicable account quotas.

## What you are deploying

- **Workers** serves the dashboard, application API, and MCP endpoint.
- **D1** stores collections, document metadata, extracted text, compressed images, and the FTS5 search index.
- **Workers Builds** connects GitHub to Cloudflare for automatic builds and deployments.

Document extraction takes place in the user's browser. Original files are not uploaded; extracted text, OCR text, compressed images, and document metadata are stored in D1. Search uses D1 FTS5 keyword matching.

## 1. Create the D1 database

1. Sign in to the [Cloudflare dashboard](https://dash.cloudflare.com/).
2. Open **Workers & Pages → D1 SQL Database**.
3. Create a database named `contextforge-db`.
4. Copy its database ID and keep it private.
5. Do not commit your personal database ID to this public repository.

The repository keeps a placeholder in `apps/worker/wrangler.toml`. During deployment, the preparation script reads the `D1_DATABASE_ID` build variable and inserts it into the temporary build copy.

The Worker name in `apps/worker/wrangler.toml` is `contextforge-mcp`.

## 2. Connect GitHub using Workers Builds

1. In Cloudflare, open **Workers & Pages** and create or select a Worker connected to GitHub.
2. Select repository `irshadbj/contextforge-mcp` (or your fork) and production branch `main`.
3. Configure:

| Setting | Value |
|---|---|
| Worker name | `contextforge-mcp` |
| Root directory | `.` |
| Production branch | `main` |
| Build command | Leave empty |
| Deploy command | `pnpm run deploy` |
| Preview builds | Disabled initially |

Add this **build variable** under Workers Builds → Build variables and secrets:

| Name | Value |
|---|---|
| `D1_DATABASE_ID` | The ID of your `contextforge-db` D1 database |

This is a build-time value, not a Worker runtime secret. Do not put it in the public repository.

Do not use `npx wrangler deploy` as the deploy command. The root `pnpm run deploy` script builds the dashboard and deploys the Worker from the correct workspace.

## 3. Apply all D1 migrations in numerical order

Before using the application, create its database tables. In Cloudflare → **D1 SQL Database** → `contextforge-db` → **Console**, execute each migration in this order:

1. `apps/worker/migrations/0001_initial.sql`
2. `apps/worker/migrations/0002_oauth.sql`
3. `apps/worker/migrations/0003_checksums.sql`
4. `apps/worker/migrations/0004_google_drive.sql`
5. `apps/worker/migrations/0005_presentations.sql`
6. `apps/worker/migrations/0006_dashboard_settings.sql`

Apply every migration in numerical order. The last migration creates the encrypted settings table required by the dashboard Settings page.

## 4. Add the Worker secrets

After the first deployment, open **Workers & Pages → contextforge-mcp → Settings → Variables and Secrets**. Add these as Cloudflare **Secrets**:

| Secret name | Purpose |
|---|---|
| `ADMIN_API_KEY` | Initial MCP bearer token. It can later be replaced from Dashboard → Settings. |
| `DASHBOARD_PASSWORD` | Optional override for the initial dashboard password. If omitted, the initial password is `admin`. |
| `SESSION_SECRET` | Signs dashboard sessions and derives encryption keys for dashboard-managed settings and Google Drive tokens. Keep it private and stable. |

Use a unique random API key and a separate random session secret. The initial dashboard password is `admin` when `DASHBOARD_PASSWORD` is not set. The first successful login is restricted to the password-change screen; all other dashboard API access remains blocked until a new password is saved. Change it immediately. Because the default is public knowledge, anyone who reaches the dashboard first could claim the initial account. For a public deployment, set a private `DASHBOARD_PASSWORD` Worker secret before exposing the site. Never publish real credentials in source code, screenshots, or Git history.

The credentials previously shared in a chat should be treated as exposed. Generate fresh values before using this deployment.

Google Drive credentials are configured later from **Dashboard → Settings → Google Drive integration**. Do not add them to the public repository. ContextForge derives the token-encryption key from `SESSION_SECRET`; a separate `GOOGLE_TOKEN_ENCRYPTION_KEY` is not required.

## 5. Open and configure the dashboard

1. Open the `workers.dev` URL provided by Cloudflare.
2. Sign in with the `DASHBOARD_PASSWORD` secret.
3. Open **Settings** to:
   - Change the dashboard password.
   - Replace the MCP admin API key.
   - Change the application name and upload limit.
   - Configure Google Drive OAuth and Picker credentials.

The dashboard password is stored as a salted PBKDF2 hash encrypted in D1. Other dashboard-managed credentials are encrypted using AES-GCM with a key derived from `SESSION_SECRET`. The dashboard never returns saved secrets in plaintext.

**Important:** Do not rotate `SESSION_SECRET` after saving settings or connecting Google Drive unless you are prepared to lose access to the encrypted settings and Drive tokens and configure them again. Keep a secure backup of this secret.

Current limits:
- Original file size: 50 MB by default; adjustable from 1–100 MB in Dashboard → Settings.
- Extracted text and OCR: up to 500,000 characters per document.
- Browser-based English OCR processes supported embedded images, up to 60 images per file.
- Compressed image payload is subject to the per-document storage budget.
- Legacy DOC/PPT files must be converted to DOCX/PPTX.

Original files stay on the user's device. Keep separate backups of all original study files.

## 6. Configure optional Google Drive access

Open **Dashboard → Settings → Google Drive integration** and enter:

- Google OAuth Client ID
- Google OAuth Client Secret
- Google API Key (for Google Picker)
- Google Cloud Project Number

Save the values. ContextForge encrypts them in D1. Add the exact redirect URI shown in the Settings page to the Google OAuth client, and enable Google Drive API and Google Picker API in the same Google Cloud project.

Google Drive remains disabled until all four values are configured. Apply migrations `0004_google_drive.sql` and `0006_dashboard_settings.sql` before enabling Drive. The dashboard supports selected-file/folder selection. A six-hour Cron Trigger checks the Drive Changes API and marks changed sources as stale; refresh or re-index marked items from the dashboard. The scheduled check cannot perform browser-based PDF/Office extraction while the browser is closed.

## 7. Connect an MCP client

Use:

```text
https://YOUR-WORKER.workers.dev/mcp
```

For OAuth 2.1 clients, enter the MCP URL and follow the browser authorization flow. ContextForge supports Dynamic Client Registration and Authorization Code with PKCE (S256). The authorization page uses the dashboard password and requires explicit approval.

For clients using a bearer token:

- **Transport:** Streamable HTTP
- **Server URL:** `https://YOUR-WORKER.workers.dev/mcp`
- **HTTP header:** `Authorization: Bearer YOUR_ADMIN_API_KEY`

Keep the bearer token private.

## 8. Verify the deployment

| Address | Expected result |
|---|---|
| `https://YOUR-WORKER.workers.dev/` | ContextForge dashboard |
| `https://YOUR-WORKER.workers.dev/health` | JSON health response |
| `https://YOUR-WORKER.workers.dev/mcp` | Unauthorized without a valid bearer token or OAuth authorization |
| `https://YOUR-WORKER.workers.dev/.well-known/oauth-authorization-server` | OAuth authorization-server metadata |
| `https://YOUR-WORKER.workers.dev/.well-known/oauth-protected-resource/mcp` | MCP protected-resource metadata |

Upload a small text-based PDF or presentation. Wait for its status to become `indexed`, then query the MCP server using words found in the document.

## 9. Automatic updates

After Workers Builds is connected, pushes to `main` trigger the configured production build and deployment. Check **Workers & Pages → contextforge-mcp → Builds** if a deployment fails.

Do not commit database IDs, API keys, passwords, session secrets, `.dev.vars`, or other private deployment configuration.

## 10. Security, limits, and backups

- Treat each deployment as a private, single-administrator instance.
- Search is keyword-based, not semantic.
- Browser extraction depends on the user's available memory and browser performance.
- Test Urdu and other non-Latin scripts with your own materials before relying on large multilingual collections.
- Cloudflare Free quotas are limited. Review current [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/).
- Back up D1 and keep separate copies of original study files.
