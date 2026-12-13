import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { exportPresentationHtml, exportPresentationPptx, printPresentationPdf } from "./presentationExport";

type Slide = {
  slide_id: string;
  position: number;
  title?: string | null;
  layout: string;
  content: Record<string, any>;
  speaker_notes?: string | null;
  citations: Record<string, any>[];
};
type Presentation = {
  id: string;
  title: string;
  description?: string | null;
  presentation_type?: string | null;
  source_document_ids: string[];
  design: Record<string, any>;
  revision: number;
  created_at: string;
  updated_at: string;
  slides: Slide[];
};
type Summary = Omit<Presentation, "slides" | "design" | "source_document_ids"> & { slide_count: number };

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...init });
  const data = await response.json().catch(() => ({})) as any;
  if (!response.ok) throw new Error(data?.error?.message || data?.error || "Request failed (HTTP " + response.status + ").");
  return data as T;
}
function downloadJson(value: unknown, filename: string) {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url; anchor.download = filename; anchor.click();
  URL.revokeObjectURL(url);
}
function cssStyle(value: unknown): CSSProperties {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as CSSProperties;
}
function renderElement(element: any, index: number) {
  if (!element || typeof element !== "object") return null;
  const style = cssStyle(element.style);
  const key = element.id || index;
  const type = String(element.type || "text").toLowerCase();
  if (type === "text" || type === "paragraph" || type === "heading" || type === "title") {
    const text = String(element.text ?? element.value ?? "");
    if (element.role === "title" || type === "title" || type === "heading") return <h2 key={key} style={style}>{text}</h2>;
    if (element.role === "subtitle") return <p className="presentationSubtitle" key={key} style={style}>{text}</p>;
    return <p className="presentationText" key={key} style={style}>{text}</p>;
  }
  if (type === "list" || type === "bullet-list" || type === "bullets" || type === "ordered-list") {
    const items = Array.isArray(element.items) ? element.items : [];
    const Tag = type === "ordered-list" || element.ordered ? "ol" : "ul";
    return <Tag className="presentationList" key={key} style={style}>{items.map((item: any, i: number) => <li key={i}>{typeof item === "string" ? item : String(item?.text ?? item?.label ?? JSON.stringify(item))}</li>)}</Tag>;
  }
  if (type === "image") {
    const src = element.src || element.data_uri || element.url;
    if (typeof src !== "string" || !/^(data:image\/(png|jpeg|jpg|webp|gif);base64,|https?:\/\/)/i.test(src)) return <div className="presentationUnsupported" key={key}>Image reference is unavailable or unsupported.</div>;
    return <figure className="presentationFigure" key={key} style={style}><img src={src} alt={String(element.alt || "")}/>{element.caption && <figcaption>{String(element.caption)}</figcaption>}</figure>;
  }
  if (type === "table") {
    const headers = Array.isArray(element.headers) ? element.headers : [];
    const rows = Array.isArray(element.rows) ? element.rows : [];
    return <div className="presentationTableWrap" key={key} style={style}><table className="presentationTable">{headers.length > 0 && <thead><tr>{headers.map((h: any, i: number) => <th key={i}>{String(h)}</th>)}</tr></thead>}<tbody>{rows.map((row: any, i: number) => <tr key={i}>{(Array.isArray(row) ? row : [row]).map((cell: any, j: number) => <td key={j}>{String(cell ?? "")}</td>)}</tr>)}</tbody></table></div>;
  }
  if (type === "quote" || type === "callout") return <blockquote className={"presentationCallout " + type} key={key} style={style}>{String(element.text || element.value || "")}{element.attribution && <cite>{String(element.attribution)}</cite>}</blockquote>;
  if (type === "divider") return <hr key={key} style={style}/>;
  if (type === "flow" || type === "flowchart" || type === "steps") {
    const items = Array.isArray(element.items) ? element.items : [];
    return <div className="presentationFlow" key={key} style={style}>{items.map((item: any, i: number) => <div className="presentationFlowItem" key={i}><div>{String(item?.title || item?.label || item?.text || item)}</div>{i < items.length - 1 && <span aria-hidden="true">↓</span>}</div>)}</div>;
  }
  if (type === "chart") {
    const values = Array.isArray(element.data) ? element.data : [];
    const max = Math.max(1, ...values.map((item: any) => Number(item.value ?? item.y ?? 0)));
    return <div className="presentationChart" key={key} style={style}>{values.map((item: any, i: number) => <div className="presentationBarRow" key={i}><span>{String(item.label ?? item.name ?? item.x ?? "")}</span><div className="presentationBarTrack"><div className="presentationBar" style={{ width: Math.max(0, Number(item.value ?? item.y ?? 0) / max * 100) + "%" }}/></div><strong>{String(item.value ?? item.y ?? "")}</strong></div>)}</div>;
  }
  if (type === "equation" || type === "math") return <div className="presentationEquation" key={key} style={style}>{String(element.expression || element.text || element.value || "")}</div>;
  if (type === "shape") return <div className="presentationShape" key={key} style={style}>{String(element.text || "")}</div>;
  return <div className="presentationUnsupported" key={key}>Unsupported slide element: {type}. The original structured data is preserved in the presentation JSON.</div>;
}

export default function PresentationLibrary() {
  const [items, setItems] = useState<Summary[]>([]);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Presentation | null>(null);
  const [index, setIndex] = useState(0);
  const [overview, setOverview] = useState(false);
  const [notes, setNotes] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [exportBusy, setExportBusy] = useState("");
  const [exportMessage, setExportMessage] = useState("");
  const [importBusy, setImportBusy] = useState(false);
  const importInput = useRef<HTMLInputElement>(null);

  async function load() {
    setBusy(true); setError("");
    try {
      const data = await api<{presentations: Summary[]}>("/api/presentations?limit=100");
      setItems(data.presentations || []);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not load presentations."); }
    finally { setBusy(false); }
  }
  useEffect(() => { void load(); }, []);
  const filtered = useMemo(() => items.filter(item => (item.title + " " + (item.description || "") + " " + (item.presentation_type || "")).toLowerCase().includes(query.toLowerCase())), [items, query]);
  const slide = selected?.slides[index];
  const theme = selected?.design?.theme || {};
  const stageStyle: CSSProperties = {
    background: slide?.content?.background || theme.background || "#101827",
    color: slide?.content?.foreground || theme.foreground || "#f8fafc",
    fontFamily: selected?.design?.typography?.body || "Inter, system-ui, sans-serif",
    "--slide-accent": theme.accent || "#9ab9ff"
  } as CSSProperties & { "--slide-accent": string };

  async function open(item: Summary) {
    setBusy(true); setError("");
    try {
      const data = await api<Presentation>("/api/presentations/" + encodeURIComponent(item.id));
      setSelected(data); setIndex(0); setOverview(false); setNotes(false);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not open presentation."); }
    finally { setBusy(false); }
  }
  async function remove(item: Summary) {
    if (!window.confirm("Permanently delete presentation “" + item.title + "” and all its slides?")) return;
    try {
      await api("/api/presentations/" + encodeURIComponent(item.id), { method: "DELETE" });
      if (selected?.id === item.id) setSelected(null);
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not delete presentation."); }
  }

  async function importJson(file: File) {
    setImportBusy(true); setError(""); setExportMessage("");
    try {
      if (file.size > 1_000_000) throw new Error("The JSON file exceeds the 1 MB import limit.");
      const parsed = JSON.parse(await file.text());
      const value = parsed?.presentation && typeof parsed.presentation === "object" ? parsed.presentation : parsed;
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The JSON root must be a presentation object.");
      if (typeof value.title !== "string" || !value.title.trim()) throw new Error("The presentation JSON must include a non-empty title.");
      if (!Array.isArray(value.slides) || value.slides.length < 1 || value.slides.length > 200) throw new Error("The presentation must contain between 1 and 200 slides.");
      const payload = {
        title: value.title.trim(),
        description: typeof value.description === "string" ? value.description : undefined,
        presentation_type: typeof value.presentation_type === "string" ? value.presentation_type : undefined,
        source_document_ids: Array.isArray(value.source_document_ids) ? value.source_document_ids : [],
        design: value.design && typeof value.design === "object" && !Array.isArray(value.design) ? value.design : {},
        slides: value.slides.map((slide: any, i: number) => ({
          slide_id: typeof slide?.slide_id === "string" ? slide.slide_id : undefined,
          title: typeof slide?.title === "string" ? slide.title : undefined,
          layout: typeof slide?.layout === "string" && slide.layout ? slide.layout : "default",
          content: slide?.content && typeof slide.content === "object" && !Array.isArray(slide.content) ? slide.content : {},
          speaker_notes: typeof slide?.speaker_notes === "string" ? slide.speaker_notes : undefined,
          citations: Array.isArray(slide?.citations) ? slide.citations : []
        }))
      };
      const result = await api<{presentation_id: string; title: string; slide_count: number}>("/api/presentations", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload)
      });
      setExportMessage("Imported “" + result.title + "” (" + result.slide_count + " slides).");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not import the JSON presentation.");
    } finally {
      setImportBusy(false);
      if (importInput.current) importInput.current.value = "";
    }
  }

  async function exportPptx() {
    if (!selected) return;
    setExportBusy("pptx"); setError(""); setExportMessage("");
    try {
      await exportPresentationPptx(selected);
      setExportMessage("PowerPoint file generated. Text, tables and diagrams are editable PowerPoint objects where supported.");
    } catch (e) { setError(e instanceof Error ? e.message : "PowerPoint export failed."); }
    finally { setExportBusy(""); }
  }
  async function exportHtml() {
    if (!selected) return;
    setExportBusy("html"); setError(""); setExportMessage("");
    try {
      await exportPresentationHtml(selected);
      setExportMessage("Standalone HTML downloaded with presentation styles and embedded images.");
    } catch (e) { setError(e instanceof Error ? e.message : "HTML export failed."); }
    finally { setExportBusy(""); }
  }
  function exportPdf() {
    if (!selected) return;
    setError(""); setExportMessage("");
    try {
      printPresentationPdf(selected);
      setExportMessage("Print dialog opened. Choose “Save as PDF” as the destination to create the PDF file.");
    } catch (e) { setError(e instanceof Error ? e.message : "Could not open the PDF print view."); }
  }
  useEffect(() => {
    if (!selected || overview) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "ArrowRight") setIndex(value => Math.min(selected.slides.length - 1, value + 1));
      if (event.key === "ArrowLeft") setIndex(value => Math.max(0, value - 1));
      if (event.key === "Escape") setOverview(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected, overview]);

  if (selected) {
    return <section className="presentationStudio">
      <div className="presentationToolbar">
        <button className="secondary" onClick={() => setSelected(null)}>← All presentations</button>
        <div className="presentationToolbarTitle"><strong>{selected.title}</strong><span>{selected.presentation_type || "AI-authored presentation"} · {selected.slides.length} slides · revision {selected.revision}</span></div>
        <button className="secondary" onClick={() => setOverview(value => !value)}>{overview ? "Close overview" : "Slide overview"}</button>
        <button className="secondary" disabled={!!exportBusy} onClick={() => void exportPptx()}>{exportBusy === "pptx" ? "Preparing PPTX…" : "Export PPTX"}</button>
        <button className="secondary" disabled={!!exportBusy} onClick={() => void exportHtml()}>{exportBusy === "html" ? "Preparing HTML…" : "Export HTML"}</button>
        <button className="secondary" disabled={!!exportBusy} onClick={exportPdf}>Print / Save PDF</button>
        <button className="secondary" onClick={() => downloadJson(selected, (selected.title || "presentation").replace(/[^a-z0-9-_]+/gi,"-").toLowerCase() + ".json")}>Export JSON</button>
      </div>
      {error && <div className="notice">{error}</div>}
      {exportMessage && <div className="notice">{exportMessage}</div>}
      {overview ? <div className="presentationOverview">{selected.slides.map((item, i) => <button className={"presentationThumb " + (i === index ? "active" : "")} key={item.slide_id} onClick={() => { setIndex(i); setOverview(false); }}><span>{String(i + 1).padStart(2,"0")}</span><strong>{item.title || item.content?.title || "Slide " + (i + 1)}</strong><small>{item.layout}</small></button>)}</div> :
        <div className="presentationStage" style={{ ...stageStyle, aspectRatio: String(selected.design?.aspect_ratio || "16/9").replace(":","/") }}>
          <div className="presentationSlideMeta"><span>{selected.title}</span><span>{index + 1} / {selected.slides.length}</span></div>
          <div className={"presentationSlide layout-" + String(slide?.layout || "default").replace(/[^a-z0-9_-]/gi,"")} style={cssStyle(slide?.content?.style)}>
            {slide?.title && <h1 style={{fontFamily:selected.design?.typography?.heading || undefined}}>{slide.title}</h1>}
            {Array.isArray(slide?.content?.elements) ? slide.content.elements.map(renderElement) :
              Array.isArray(slide?.content?.blocks) ? slide.content.blocks.map(renderElement) :
              slide?.content?.text ? <p className="presentationText">{String(slide.content.text)}</p> :
              <pre className="presentationRaw">{JSON.stringify(slide?.content || {}, null, 2)}</pre>}
          </div>
          {slide && Array.isArray(slide.citations) && slide.citations.length > 0 && <div className="presentationCitations"><strong>Sources</strong>{slide.citations.map((citation, i) => <span key={i}>{String(citation.label || citation.document_title || citation.document_id || "Source")} {citation.location ? "· " + String(citation.location) : ""}</span>)}</div>}
          {notes && slide?.speaker_notes && <aside className="presentationNotes"><strong>Speaker notes</strong><p>{slide.speaker_notes}</p></aside>}
          <div className="presentationControls"><button className="secondary" disabled={index === 0} onClick={() => setIndex(value => Math.max(0,value-1))}>← Previous</button><button className="secondary" onClick={() => setNotes(value => !value)}>{notes ? "Hide notes" : "Speaker notes"}</button><button disabled={index >= selected.slides.length - 1} onClick={() => setIndex(value => Math.min(selected.slides.length - 1,value+1))}>Next →</button></div>
        </div>}
    </section>;
  }

  return <section className="presentationStudio">
    <div className="presentationLibraryHead"><div><p className="eyebrow">AI-AUTHORED PRESENTATIONS</p><h1>Presentation library</h1><p className="muted">Presentations created and maintained by your connected MCP AI client.</p></div><div className="presentationLibraryActions"><input ref={importInput} type="file" accept=".json,application/json" hidden onChange={event => { const file = event.target.files?.[0]; if (file) void importJson(file); }}/><button className="secondary" onClick={() => importInput.current?.click()} disabled={importBusy}>{importBusy ? "Importing…" : "Import JSON"}</button><button className="secondary" onClick={() => void load()} disabled={busy}>Refresh</button></div></div>
    <input className="searchInput" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search presentations by title, type or description…"/>
    {error && <div className="notice">{error}</div>}
    {exportMessage && <div className="notice">{exportMessage}</div>}
    {busy ? <div className="empty">Loading presentations…</div> : filtered.length ? <div className="presentationCards">{filtered.map(item => <article className="presentationCard" key={item.id}><div className="presentationCardIcon">▤</div><div className="presentationCardBody"><h2>{item.title}</h2><p>{item.description || "No description supplied."}</p><div className="presentationCardMeta"><span>{item.presentation_type || "AI-selected format"}</span><span>{item.slide_count} slides</span><span>Revision {item.revision}</span></div><small className="muted">Updated {new Date(item.updated_at).toLocaleString()}</small></div><div className="presentationCardActions"><button onClick={() => void open(item)}>View</button><button className="secondary dangerButton" onClick={() => void remove(item)}>Delete</button></div></article>)}</div> : <div className="presentationEmpty"><div>▤</div><h2>No presentations saved yet</h2><p>Ask your connected AI client to read resources, design a presentation, and save it using the ContextForge MCP presentation tools.</p></div>}
  </section>;
}
