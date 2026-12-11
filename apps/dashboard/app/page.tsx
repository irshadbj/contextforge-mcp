"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";

type DocumentRow = {
  id: string;
  title: string;
  file_name: string;
  file_size_bytes: number;
  status: "uploaded" | "processing" | "indexed" | "failed";
  collection: string;
  error_message?: string | null;
  created_at: string;
};

function formatBytes(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

export default function Home() {
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [password, setPassword] = useState("");
  const [documents, setDocuments] = useState<DocumentRow[]>([]);
  const [file, setFile] = useState<File | null>(null);
  const [collection, setCollection] = useState("Anesthesia");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [query, setQuery] = useState("");
  const [processingId, setProcessingId] = useState("");

  const loadDocuments = useCallback(async () => {
    const response = await fetch("/api/documents", { cache: "no-store" });
    if (response.status === 401) {
      setAuthenticated(false);
      return;
    }
    if (!response.ok) throw new Error(await response.text());
    setDocuments(await response.json());
  }, []);

  useEffect(() => {
    fetch("/api/session").then((r) => r.json()).then(async (data) => {
      setAuthenticated(Boolean(data.authenticated));
      if (data.authenticated) {
        try { await loadDocuments(); } catch (error) { setMessage(error instanceof Error ? error.message : "Could not load documents."); }
      }
    }).catch(() => setAuthenticated(false));
  }, [loadDocuments]);

  async function login(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch("/api/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Login failed.");
      setAuthenticated(true);
      setPassword("");
      await loadDocuments();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Login failed.");
    } finally {
      setBusy(false);
    }
  }

  async function upload(event: FormEvent) {
    event.preventDefault();
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) { setMessage("Dashboard uploads are limited to approximately 4 MB by Vercel. Use the direct Worker upload endpoint for larger files."); return; }
    setBusy(true);
    setMessage("");
    try {
      const form = new FormData();
      form.set("file", file);
      form.set("collection", collection);
      const response = await fetch("/api/upload", { method: "POST", body: form });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Upload failed.");
      setMessage("Uploaded " + file.name + ". Document ID: " + (data.document?.id || "created") + ". Run process_document in your MCP client to index it.");
      setFile(null);
      await loadDocuments();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Upload failed.");
    } finally {
      setBusy(false);
    }
  }


  async function processDocument(documentId: string) {
    setProcessingId(documentId);
    setMessage("");
    try {
      const response = await fetch("/api/process", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ document_id: documentId })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Indexing failed.");
      setMessage("Document indexed successfully. Extracted " + data.extracted_characters + " characters into " + data.chunks + " chunks.");
      await loadDocuments();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Indexing failed.");
      await loadDocuments().catch(() => undefined);
    } finally {
      setProcessingId("");
    }
  }

  async function logout() {
    await fetch("/api/session", { method: "DELETE" });
    setAuthenticated(false);
    setDocuments([]);
  }

  const filtered = documents.filter((doc) =>
    (doc.title + " " + doc.file_name + " " + doc.collection + " " + doc.status).toLowerCase().includes(query.toLowerCase())
  );

  if (authenticated === null) return <main className="shell"><div className="panel">Loading ContextForge…</div></main>;

  if (!authenticated) {
    return (
      <main className="shell loginShell">
        <div className="brand">◈ ContextForge</div>
        <section className="panel loginPanel">
          <p className="eyebrow">PRIVATE STUDY LIBRARY</p>
          <h1>Welcome back.</h1>
          <p className="muted">Sign in to manage your study materials and document index.</p>
          <form onSubmit={login} className="stack">
            <label htmlFor="password">Dashboard password</label>
            <input id="password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
            <button disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
          </form>
          {message && <p className="notice">{message}</p>}
          <p className="small muted">Set DASHBOARD_PASSWORD in the Vercel project environment variables.</p>
        </section>
      </main>
    );
  }

  return (
    <main className="shell">
      <header className="topbar">
        <div><div className="brand">◈ ContextForge</div><p className="muted small">Your source-grounded study library</p></div>
        <button className="secondary" onClick={logout}>Sign out</button>
      </header>

      <section className="hero">
        <p className="eyebrow">KNOWLEDGE WORKSPACE</p>
        <h1>Your materials.<br/>Ready for retrieval.</h1>
        <p className="muted">Upload study documents to private storage, then index them for semantic and keyword search through MCP.</p>
      </section>

      <section className="panel">
        <div className="sectionHead"><div><p className="eyebrow">ADD MATERIAL</p><h2>Upload a document</h2></div><span className="tag">Private storage</span></div>
        <form onSubmit={upload} className="uploadGrid">
          <label className="filePicker">
            <span>{file ? file.name : "Choose a PDF, PPTX, DOCX, spreadsheet or text file"}</span>
            <input type="file" accept=".pdf,.pptx,.docx,.xlsx,.xls,.csv,.txt,.md,.html,.htm,.jpg,.jpeg,.png" onChange={(e) => setFile(e.target.files?.[0] || null)} />
          </label>
          <input aria-label="Collection" value={collection} onChange={(e) => setCollection(e.target.value)} placeholder="Collection" />
          <button disabled={busy || !file}>{busy ? "Uploading…" : "Upload material"}</button>
        </form>
        <p className="small muted">Dashboard upload limit: approximately 4 MB. Larger files can be uploaded directly to the Worker API. Scanned PDFs and images need OCR before their contents can be indexed.</p>
      </section>

      {message && <div className="notice">{message}</div>}

      <section className="librarySection">
        <div className="sectionHead"><div><p className="eyebrow">LIBRARY</p><h2>Study documents <span className="count">{documents.length}</span></h2></div><button className="secondary" onClick={() => loadDocuments().catch((e) => setMessage(e.message))}>Refresh</button></div>
        <input className="searchInput" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter by title, collection or status…" />
        <div className="documentList">
          {filtered.length === 0 && <div className="empty">No documents found. Upload your first study material above.</div>}
          {filtered.map((doc) => (
            <article className="documentRow" key={doc.id}>
              <div className="fileIcon">▤</div>
              <div className="documentInfo"><strong>{doc.title}</strong><span className="muted small">{doc.file_name} · {formatBytes(doc.file_size_bytes)} · {doc.collection}</span>{doc.error_message && <span className="errorText">{doc.error_message}</span>}</div>
              <div className="documentActions">{doc.status !== "indexed" && <button className="miniButton" disabled={processingId === doc.id || doc.status === "processing"} onClick={() => processDocument(doc.id)}>{processingId === doc.id ? "Indexing…" : "Index now"}</button>}<span className={"status " + doc.status}>{doc.status}</span></div>
            </article>
          ))}
        </div>
      </section>
      <footer className="footer">ContextForge MCP · Source files stay in your private R2 bucket.</footer>
    </main>
  );
}
