# Google Drive integration

This guide describes the selected-file Google Drive connection. Google Drive is an additional source; local uploads continue to work independently. Drive is disabled by default until all five Google configuration values are present. With missing or partial configuration, status/source endpoints return safe empty results, connection and Picker actions explain that setup is incomplete, and the scheduled job performs no Drive database work.

## Access model

ContextForge requests the Google OAuth scope `https://www.googleapis.com/auth/drive.file`. This is the selected-file/app-created-file scope, not full-drive read access. Users choose individual files with Google Picker. ContextForge does not request `drive.readonly` or enumerate an entire Drive.

**Folder selection is deliberately conservative:** selecting a folder does not guarantee that every existing child file is authorized under `drive.file`. The first release accepts a selected folder and attempts to list its immediate children under the same restricted scope. Only children the Drive API makes available to the app are imported; inaccessible children are not granted implicitly. Folder traversal is one level deep in this release.

## Data flow

1. An administrator signs in to the ContextForge dashboard.
2. The administrator connects a Google account through Google's OAuth authorization-code flow.
3. ContextForge stores the refresh/access tokens encrypted in D1. The encryption key is a Worker secret and is never sent to the browser.
4. Google Picker presents files the user can select. The browser receives a short-lived access token only for the Picker/API interaction.
5. Selected file metadata is stored in D1. The source file remains in Google Drive.
6. ContextForge retrieves/export selected files and sends them through the existing extraction and indexing pipeline. The extracted text, page/slide metadata, and compressed image previews are stored in D1; original Drive binaries are not copied into R2 or retained by ContextForge.
7. Manual sync can be started from the dashboard. Scheduled sync uses a six-hour Cloudflare Cron Trigger to check the Google Drive Changes API and identify sources that need refreshing. The scheduled job marks changed sources as stale and removes deleted/revoked sources from active search. It does not re-run the browser-based PDF/Office/image extraction pipeline in the background; an administrator must use **Import / refresh** in the dashboard to re-extract and re-index changed content.

## Supported Google-native files

- Google Docs: export as DOCX for the existing document extractor.
- Google Sheets: export as XLSX.
- Google Slides: export as PPTX.

Other selected files use their original Drive binary format when it is supported by the existing browser extractor (PDF, DOCX, PPTX, XLSX, XLS, CSV, TXT, Markdown, HTML, and supported image formats). Google-native exports and large binary files remain subject to the current browser and D1 indexing limits.

## Synchronization semantics

- **Manual:** an administrator can check selected sources and refresh their extracted content.
- **Scheduled:** a Worker Cron Trigger checks the Drive Changes API every six hours and marks changed sources as stale. An administrator then selects **Import / refresh** in the dashboard to re-extract and replace the indexed content. Deleted or access-revoked sources are excluded from active search without deleting unrelated local documents.
- A Drive file's ID is the stable source identity. Modified time/revision and checksum are used to detect changes.
- When a changed source is re-imported, ContextForge reuses the Drive source record and points it to the newly indexed document. The previous document version is deactivated in search but remains in the dashboard until the administrator deletes it.
- Disconnecting Google Drive revokes the stored connection where possible and removes encrypted OAuth credentials. It does not delete indexed documents unless the administrator explicitly chooses to remove the imported Drive materials.

## Required Google Cloud configuration

Create a Google Cloud project and configure the OAuth consent screen. Create an OAuth 2.0 **Web application** client. Add this exact redirect URI after deploying ContextForge:

```text
https://YOUR-WORKER.workers.dev/drive/callback
```

Enable the Google Drive API and configure Google Picker. The browser API key should be restricted to the deployed ContextForge origin, `https://docs.google.com/*` (Picker runs in a Google-hosted iframe), and the Google Picker/Drive APIs. The Picker builder also needs the numeric Google Cloud project number. Keep the OAuth client secret and token-encryption key private.

Add these Worker secrets:

- `GOOGLE_CLIENT_ID` — OAuth web client ID.
- `GOOGLE_CLIENT_SECRET` — OAuth web client secret.
- `GOOGLE_API_KEY` — restricted Google API key used by Picker.
- `GOOGLE_CLOUD_PROJECT_NUMBER` — numeric Google Cloud project number used as the Picker App ID (Worker variable; not a secret).
- `GOOGLE_TOKEN_ENCRYPTION_KEY` — 32 random bytes encoded as base64; used for AES-GCM encryption of refresh/access tokens at rest.

Do not add these values to GitHub, dashboard HTML, or build variables. The OAuth client ID and restricted Picker API key may be delivered to the authenticated dashboard at runtime; the client secret and encryption key must never be exposed.

## D1 migration

Apply `apps/worker/migrations/0004_google_drive.sql` after migrations 0001–0003. Use the Cloudflare D1 Console and execute the complete SQL file.

## Privacy and operational limits

- ContextForge does not request full-drive access.
- Google Drive access is limited to the account that the administrator explicitly connects and files selected through Picker.
- Tokens are encrypted at rest in D1. Rotate the encryption key only with a planned re-encryption procedure; replacing it without re-encrypting stored tokens makes the connection unusable.
- Scheduled checks consume Worker and D1 quotas. Configure a conservative cadence and monitor Cloudflare usage.
- The no-R2 design stores extracted content and compressed image previews in D1, not original file binaries. Large image-heavy files may exceed D1 document budgets.
- Google OAuth consent-screen publishing and verification requirements depend on the Google Cloud project, audience, and requested scopes. Complete Google's required setup before production use.
