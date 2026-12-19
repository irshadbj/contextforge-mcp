import { FormEvent, useEffect, useState } from "react";

type Settings = {
  app_name: string;
  max_upload_mb: number;
  admin_api_key_configured: boolean;
  dashboard_password_configured: boolean;
  session_secret_configured: boolean;
  google_drive: { client_id: boolean; client_secret: boolean; api_key: boolean; project_number: boolean };
  google_drive_configured: boolean;
};
type Props = { onLibrary: () => void; onPresentations: () => void; onLogout: () => void; forcePasswordChange?: boolean; suggestDefaultPassword?: boolean };
async function requestJson<T>(response: Response): Promise<T> {
  const data = await response.json().catch(() => ({})) as any;
  if (!response.ok) {
    const detail = data?.error;
    throw new Error(typeof detail === "string" ? detail : detail?.message || data?.message || "The request could not be completed (HTTP " + response.status + ").");
  }
  return data as T;
}
export default function SettingsPanel({ onLibrary, onPresentations, onLogout, forcePasswordChange = false, suggestDefaultPassword = false }: Props) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [appName, setAppName] = useState("ContextForge MCP");
  const [maxUploadMb, setMaxUploadMb] = useState("50");
  const [adminApiKey, setAdminApiKey] = useState("");
  const [googleClientId, setGoogleClientId] = useState("");
  const [googleClientSecret, setGoogleClientSecret] = useState("");
  const [googleApiKey, setGoogleApiKey] = useState("");
  const [googleProjectNumber, setGoogleProjectNumber] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  async function loadSettings() {
    setError("");
    const data = await requestJson<Settings>(await fetch("/api/settings", { cache: "no-store" }));
    setSettings(data);
    setAppName(data.app_name);
    setMaxUploadMb(String(data.max_upload_mb));
  }
  useEffect(() => { loadSettings().catch((reason) => setError(reason instanceof Error ? reason.message : "Could not load settings.")); }, []);

  async function saveSettings(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(""); setMessage("");
    try {
      const body: Record<string, unknown> = { app_name: appName, max_upload_mb: Number(maxUploadMb) };
      if (adminApiKey.trim()) body.admin_api_key = adminApiKey.trim();
      if (googleClientId.trim()) body.google_client_id = googleClientId.trim();
      if (googleClientSecret.trim()) body.google_client_secret = googleClientSecret.trim();
      if (googleApiKey.trim()) body.google_api_key = googleApiKey.trim();
      if (googleProjectNumber.trim()) body.google_cloud_project_number = googleProjectNumber.trim();
      await requestJson(await fetch("/api/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
      setAdminApiKey(""); setGoogleClientId(""); setGoogleClientSecret(""); setGoogleApiKey(""); setGoogleProjectNumber("");
      await loadSettings();
      setMessage("Settings saved. New values are active on subsequent requests.");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not save settings."); }
    finally { setBusy(false); }
  }

  async function clearGoogleSettings() {
    if (!window.confirm("Remove all saved Google Drive API credentials? Existing Drive connection tokens will remain encrypted, but Drive access will be disabled until credentials are configured again.")) return;
    setBusy(true); setError(""); setMessage("");
    try {
      await requestJson(await fetch("/api/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ clear_google_fields: ["google_client_id", "google_client_secret", "google_api_key", "google_cloud_project_number"] }) }));
      await loadSettings(); setMessage("Google Drive configuration cleared.");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not clear Google Drive settings."); }
    finally { setBusy(false); }
  }

  async function changePassword(event: FormEvent) {
    event.preventDefault(); setError(""); setMessage("");
    if (newPassword !== confirmPassword) { setError("The new password and confirmation do not match."); return; }
    setBusy(true);
    try {
      await requestJson(await fetch("/api/settings/password", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }) }));
      setCurrentPassword(""); setNewPassword(""); setConfirmPassword("");
      setMessage("Dashboard password changed. Other active sessions have been invalidated.");
      await loadSettings();
      
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not change the password."); }
    finally { setBusy(false); }
  }

  const status = (ready: boolean) => <span className={ready ? "settingsStatus ready" : "settingsStatus missing"}>{ready ? "Configured" : "Not configured"}</span>;
  return (
    <main className="shell">
      <header className="topbar">
        <a className="brandLink" href="/" aria-label="ContextForge home"><span className="brandMark">CF</span><span className="brandText">ContextForge</span></a>
        <div className="toolbar">
          {!forcePasswordChange && <><button className="secondary presentationNavButton" onClick={onLibrary}>Study library</button>
          <button className="secondary presentationNavButton" onClick={onPresentations}>Presentations</button></>}
        </div>
        {!forcePasswordChange && <button className="logoutButton" onClick={onLogout}><span aria-hidden="true">↗</span> Sign out</button>}
      </header>
      <div className="settingsHeading"><div><p className="eyebrow">{forcePasswordChange ? "SECURITY SETUP REQUIRED" : "WORKER CONFIGURATION"}</p><h1>{forcePasswordChange ? "Change your default password" : "Settings"}</h1><p className="muted">{forcePasswordChange ? "For security, you must replace the initial admin password before accessing your study library." : "Manage application options, dashboard security and Google Drive integration."}</p></div></div>
      {suggestDefaultPassword && <p className="notice" role="status">Security recommendation: the dashboard is using the default password <strong>admin</strong>. Change it here to protect your study library.</p>}
      {error && <p className="notice settingsError">{error}</p>}
      {message && <p className="notice" role="status">{message}</p>}
      {!settings ? <section className="panel">Loading settings…</section> : <>
        {!forcePasswordChange && <section className="panel settingsPanel">
          <div className="sectionHead"><div><h2>Application configuration</h2><p className="small muted">These values are stored encrypted in D1 and applied by the Worker.</p></div></div>
          <form className="settingsGrid" onSubmit={saveSettings}>
            <label>Application name<input value={appName} onChange={(event) => setAppName(event.target.value)} maxLength={80} required /></label>
            <label>Maximum upload size (MB)<input type="number" min="1" max="100" value={maxUploadMb} onChange={(event) => setMaxUploadMb(event.target.value)} required /></label>
            <label className="settingsWide">New MCP admin API key <input type="password" autoComplete="new-password" value={adminApiKey} onChange={(event) => setAdminApiKey(event.target.value)} placeholder={settings.admin_api_key_configured ? "Configured — leave blank to keep current key" : "Enter a key of at least 32 characters"} /></label>
            <p className="settingsHint settingsWide">Admin API key: {status(settings.admin_api_key_configured)}. A newly saved key replaces the existing Worker key for MCP bearer authentication. The key is never returned to this page.</p>
            <button disabled={busy}>{busy ? "Saving…" : "Save application settings"}</button>
          </form>
        </section>}

        <section className="panel settingsPanel">
          <div className="sectionHead"><div><h2>Dashboard password</h2><p className="small muted">Change the password without editing Cloudflare settings. The new password is stored as a salted PBKDF2 hash encrypted in D1.</p></div>{status(settings.dashboard_password_configured)}</div>
          <form className="settingsGrid" onSubmit={changePassword}>
            <label>Current password<input type="password" autoComplete="current-password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} required /></label>
            <label>New password<input type="password" autoComplete="new-password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} required /></label>
            <label>Confirm new password<input type="password" autoComplete="new-password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} required /></label>
            <p className="settingsHint">Choose a password that is difficult to guess. Changing it signs out other active dashboard sessions.</p>
            <button disabled={busy}>{busy ? "Updating…" : "Change dashboard password"}</button>
          </form>
        </section>

        {!forcePasswordChange && <section className="panel settingsPanel">
          <div className="sectionHead"><div><h2>Google Drive integration</h2><p className="small muted">Enter Google Cloud OAuth and Picker credentials. Values are encrypted in D1 using a key derived from SESSION_SECRET.</p></div>{status(settings.google_drive_configured)}</div>
          <div className="settingsChecklist">
            <span>OAuth Client ID {status(settings.google_drive.client_id)}</span>
            <span>OAuth Client Secret {status(settings.google_drive.client_secret)}</span>
            <span>Google API Key {status(settings.google_drive.api_key)}</span>
            <span>Cloud Project Number {status(settings.google_drive.project_number)}</span>
          </div>
          <form className="settingsGrid" onSubmit={saveSettings}>
            <label>OAuth Client ID<input value={googleClientId} onChange={(event) => setGoogleClientId(event.target.value)} placeholder={settings.google_drive.client_id ? "Configured — enter a replacement to change" : "Google OAuth client ID"} /></label>
            <label>OAuth Client Secret<input type="password" autoComplete="new-password" value={googleClientSecret} onChange={(event) => setGoogleClientSecret(event.target.value)} placeholder={settings.google_drive.client_secret ? "Configured — enter a replacement to change" : "Google OAuth client secret"} /></label>
            <label>Google API Key<input type="password" autoComplete="new-password" value={googleApiKey} onChange={(event) => setGoogleApiKey(event.target.value)} placeholder={settings.google_drive.api_key ? "Configured — enter a replacement to change" : "Google Picker API key"} /></label>
            <label>Cloud Project Number<input value={googleProjectNumber} onChange={(event) => setGoogleProjectNumber(event.target.value)} placeholder={settings.google_drive.project_number ? "Configured — enter a replacement to change" : "Google Cloud project number"} /></label>
            <div className="settingsWide settingsActions"><button disabled={busy}>{busy ? "Saving…" : "Save Google Drive credentials"}</button><button type="button" className="dangerButton" disabled={busy || !settings.google_drive_configured} onClick={clearGoogleSettings}>Clear Google Drive credentials</button></div>
          </form>
          <p className="settingsHint">After saving, add this exact redirect URI to your Google OAuth client: <code>{typeof window !== "undefined" ? window.location.origin : ""}/drive/callback</code>. Enable Google Drive API and Google Picker API in the same Google Cloud project. Connect your Google account from the Study library.</p>
        </section>}

        {!forcePasswordChange && <section className="panel settingsPanel">
          <div className="sectionHead"><div><h2>Worker master secret</h2><p className="small muted">SESSION_SECRET remains a Cloudflare Worker secret and is never stored in D1 or exposed in the dashboard.</p></div>{status(settings.session_secret_configured)}</div>
          <p className="settingsHint">This secret signs dashboard sessions and derives the encryption key for saved settings and Google Drive tokens. If you rotate it manually in Cloudflare, previously encrypted settings and saved Drive tokens will no longer be decryptable.</p>
        </section>}
      </>}
      <footer className="footer"><span>ContextForge · Configuration values are not returned in plaintext.</span><a href="/mcp" target="_blank" rel="noreferrer">MCP endpoint ↗</a></footer>
    </main>
  );
}
