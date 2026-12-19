/// <reference types="vite/client" />
import { FormEvent, useCallback, useEffect, useState } from "react";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import pdfWorker from "pdfjs-dist/legacy/build/pdf.worker.mjs?url";
import JSZip from "jszip";
import * as XLSX from "xlsx";
import { createWorker } from "tesseract.js";
import GoogleDrivePanel from "./GoogleDrivePanel";
import PresentationLibrary from "./PresentationLibrary";
import SettingsPanel from "./SettingsPanel";

(pdfjsLib as typeof pdfjsLib & { GlobalWorkerOptions: { workerSrc: string } }).GlobalWorkerOptions.workerSrc = pdfWorker;

type ImageAsset = { data_uri: string; mime_type: string; alt: string };
type RichRun = { text: string; bold?: boolean; italic?: boolean; underline?: boolean; fontSize?: number; fontFamily?: string; color?: string };
type RichLine = { runs: RichRun[] };
type Section = { text: string; ocr_text?: string; location: string; page?: number; slide?: number; section?: string; images?: ImageAsset[]; lines?: RichLine[] };
type CollectionRow = { id: string; name: string; description?: string | null; created_at?: string };
type DocumentRow = {
  id: string; title: string; file_name: string; file_size_bytes: number; passage_count?: number; description?: string | null;
  status: "uploaded" | "queued" | "processing" | "indexed" | "failed";
  collection: string; error_message?: string | null; created_at: string;
};

type DuplicateConflict = {
  file: File; duplicate: { id: string; file_name: string }; sections: Section[];
  checksum: string; description: string; collection: string; driveFileId?: string;
  imageWarning: string; ocrWarning: string;
};
type ApiError = { code?: string; message?: string; category?: string; retryable?: boolean; request_id?: string; action?: string };
function describeApiError(value: unknown, status: number, requestId?: string) {
  const detail = value && typeof value === "object" ? value as ApiError : {};
  const message = typeof value === "string" ? value : detail.message || "The server could not complete the request.";
  const parts = [message, detail.code ? "Code: " + detail.code : "HTTP " + status];
  if (detail.action) parts.push("Next step: " + detail.action);
  const id = detail.request_id || requestId;
  if (id) parts.push("Request ID: " + id);
  return parts.join("\n");
}
async function readJson<T = any>(response: Response, allowError = false): Promise<T> {
  const requestId = response.headers.get("x-request-id") || undefined;
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    const detail = response.status === 1101
      ? "Cloudflare reports that the Worker threw an exception."
      : "The server returned a web page instead of the expected JSON API response.";
    throw new Error(detail + " (HTTP " + response.status + "). Check that the latest Worker is deployed and inspect Cloudflare Workers Logs." + (requestId ? "\nRequest ID: " + requestId : ""));
  }
  const data = await response.json() as T & { error?: string | ApiError };
  if (!response.ok && !allowError) throw new Error(describeApiError(data.error, response.status, requestId));
  return data;
}
async function checksumFile(file: File): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
function formatBytes(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}
function clean(value: string) {
  return value.replace(/\r/g, "").replace(/[\t ]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
function richLinesFromPdf(content: any): RichLine[] {
  const groups = new Map<number, RichRun[]>();
  for (const item of content.items || []) {
    if (!("str" in item) || !item.str) continue;
    const y = Math.round(Number(item.transform?.[5] || 0) * 2) / 2;
    const styles = content.styles || {};
    const fontName = String(styles[item.fontName]?.fontFamily || item.fontName || "");
    const fontSize = Math.max(1, Math.round(Math.hypot(Number(item.transform?.[0] || 0), Number(item.transform?.[1] || 0)) * 10) / 10);
    const lower = fontName.toLowerCase();
    const run: RichRun = { text: item.str, fontFamily: fontName || undefined, fontSize };
    if (/(bold|black|heavy|demi|semibold)/.test(lower)) run.bold = true;
    if (/(italic|oblique)/.test(lower)) run.italic = true;
    const current = groups.get(y) || [];
    current.push(run);
    groups.set(y, current);
  }
  return [...groups.entries()].sort((a,b) => b[0] - a[0]).map(([,runs]) => ({ runs }));
}
async function compressImage(blob: Blob, alt: string): Promise<ImageAsset | null> {
  // Office files can contain WDP, EMF and TIFF images that browsers may not decode.
  // Skip an unsupported embedded image rather than failing the entire document.
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(blob); } catch { return null; }
  if (bitmap.width < 48 || bitmap.height < 48 || bitmap.width * bitmap.height < 4096) { bitmap.close(); return null; }
  let scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) { bitmap.close(); return null; }
  let compressed: Blob | null = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    compressed = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", Math.max(0.28, 0.84 - attempt * 0.055)));
    if (compressed && compressed.size <= 190 * 1024) break;
    scale *= 0.88;
  }
  bitmap.close();
  if (!compressed || compressed.size > 190 * 1024) return null;
  const dataUri = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader(); reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Could not encode an embedded image."));
    reader.readAsDataURL(compressed!);
  });
  return { data_uri: dataUri, mime_type: "image/jpeg", alt: alt.slice(0, 200) };
}
function richLinesFromXml(xml: string, family: "word" | "powerpoint"): RichLine[] {
  const parsed = new DOMParser().parseFromString(xml, "application/xml");
  if (parsed.querySelector("parsererror")) return [];
  return Array.from(parsed.getElementsByTagNameNS("*", "p")).map((paragraph) => {
    const runs = Array.from(paragraph.getElementsByTagNameNS("*", "r")).map((run) => {
      const text = Array.from(run.getElementsByTagNameNS("*", "t")).map((node) => node.textContent || "").join("");
      const props = Array.from(run.children).find((node) => node.localName === "rPr");
      const nodes = props ? Array.from(props.getElementsByTagName("*")) : [];
      const has = (name: string) => nodes.some((node) => node.localName === name && node.getAttribute("val") !== "0");
      const size = Number(nodes.find((node) => node.localName === "sz")?.getAttribute("val"));
      const colorNode = nodes.find((node) => node.localName === "color" || node.localName === "srgbClr");
      const fontNode = nodes.find((node) => node.localName === "rFonts" || node.localName === "latin");
      const result: RichRun = { text };
      if (has("b")) result.bold = true;
      if (has("i")) result.italic = true;
      if (has("u")) result.underline = true;
      if (Number.isFinite(size) && size > 0) result.fontSize = family === "word" ? size / 2 : size / 100;
      const color = colorNode?.getAttribute("val") || colorNode?.getAttribute("lastClr");
      if (color && /^[0-9a-f]{6}$/i.test(color)) result.color = "#" + color;
      const font = fontNode?.getAttribute("ascii") || fontNode?.getAttribute("typeface");
      if (font) result.fontFamily = font;
      return result;
    }).filter((run) => run.text.length);
    if (!runs.length) {
      const text = Array.from(paragraph.getElementsByTagNameNS("*", "t")).map((node) => node.textContent || "").join("");
      return { runs: text ? [{ text }] : [] };
    }
    return { runs };
  }).filter((line) => line.runs.length);
}
async function extractSections(file: File, options: { skipBackgroundImages: boolean }): Promise<Section[]> {
  const ext = file.name.split(".").pop()?.toLowerCase() || "";
  if (["jpg","jpeg","png","webp","gif"].includes(ext)) {
    const image = await compressImage(file, file.name);
    if (!image) throw new Error("The image format could not be decoded by this browser, or it could not be compressed below the 150 KB storage limit. Convert it to PNG or JPEG and try again.");
    return [{ text: "Image attachment: " + file.name, location: "Image", section: "Image", images: [image] }];
  }
  if (ext === "pdf") {
    const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
    const sections: Section[] = [];
    try {
      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
        const page = await pdf.getPage(pageNumber);
        const content = await page.getTextContent();
        const lines = richLinesFromPdf(content);
        const text = clean(lines.map((line) => line.runs.map((run) => run.text).join("")).join("\n"));
        const base = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: Math.min(1, 1000 / base.width) });
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));
        const context = canvas.getContext("2d");
        let images: ImageAsset[] = [];
        const operators = await page.getOperatorList();
        const imageOps = new Set([pdfjsLib.OPS.paintImageXObject, pdfjsLib.OPS.paintInlineImageXObject, pdfjsLib.OPS.paintImageMaskXObject]);
        const hasEmbeddedImages = operators.fnArray.some((operation) => imageOps.has(operation));
        if (context && hasEmbeddedImages) {
          await page.render({ canvas, canvasContext: context, viewport } as any).promise;
          const rendered = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.55));
          if (rendered) { const image = await compressImage(rendered, "PDF page " + pageNumber); if (image) images = [image]; }
        }
        if (text || images.length) sections.push({ text: text || "Page image (OCR is not available).", lines, location: "Page " + pageNumber, page: pageNumber, images });
        canvas.width = 0; canvas.height = 0;
      }
    } finally { await pdf.destroy(); }
    return sections;
  }
  if (ext === "pptx") {
    const zip = await JSZip.loadAsync(await file.arrayBuffer());
    const paths = Object.keys(zip.files).filter((path) => /^ppt\/slides\/slide\d+\.xml$/.test(path))
      .sort((x,y) => Number(x.match(/slide(\d+)/)?.[1]) - Number(y.match(/slide(\d+)/)?.[1]));
    const sections: Section[] = [];
    for (const path of paths) {
      const xml = await zip.file(path)!.async("text");
      const slide = Number(path.match(/slide(\d+)/)?.[1]);
      const lines = richLinesFromXml(xml, "powerpoint");
      const text = clean(lines.map((line) => line.runs.map((run) => run.text).join("")).join("\n"));
      const relPath = path.replace("slides/", "slides/_rels/") + ".rels";
      const relXml = zip.file(relPath) ? await zip.file(relPath)!.async("text") : "";
      const rels = new Map<string,string>();
      for (const match of relXml.matchAll(/<Relationship\b([^>]+)\/?\s*>/g)) {
        const id = match[1].match(/\bId="([^"]+)"/)?.[1];
        const target = match[1].match(/\bTarget="([^"]+)"/)?.[1];
        if (id && target && /\/media\//.test(target)) rels.set(id, target.replace(/^\.\.\//, "ppt/"));
      }
      const images: ImageAsset[] = [];
      let skippedImages = 0;
      const backgroundIds = new Set<string>();
      if (options.skipBackgroundImages) for (const background of xml.matchAll(/<p:bg\b[\s\S]*?<\/p:bg>/g)) for (const imageRef of background[0].matchAll(/\br:embed="([^"]+)"/g)) backgroundIds.add(imageRef[1]);
      const seenImageData = new Set<string>();
      for (const ref of xml.matchAll(/\br:embed="([^"]+)"/g)) {
        if (backgroundIds.has(ref[1])) { skippedImages++; continue; }
        const mediaPath = rels.get(ref[1]);
        if (!mediaPath || !zip.file(mediaPath)) continue;
        const image = await compressImage(await zip.file(mediaPath)!.async("blob"), "Slide " + slide + " image");
        if (image && !seenImageData.has(image.data_uri)) { images.push(image); seenImageData.add(image.data_uri); }
        else skippedImages++;
        if (images.length >= 20) break;
      }
      const imageNote = skippedImages
        ? "\nNote: " + skippedImages + " embedded image(s) were filtered or skipped (slide backgrounds, duplicates, tiny images, or unsupported formats)."
        : "";
      if (text || images.length || skippedImages) sections.push({
        text: (text || (images.length ? "Slide contains embedded images; OCR is not available." : "Slide contains images that this browser cannot decode; OCR is not available.")) + imageNote,
        lines, location: "Slide " + slide, slide, images
      });
    }
    return sections;
  }
  if (ext === "docx") {
    const buffer = await file.arrayBuffer();
    const zip = await JSZip.loadAsync(buffer);
    const documentXml = zip.file("word/document.xml") ? await zip.file("word/document.xml")!.async("text") : "";
    const lines = richLinesFromXml(documentXml, "word");
    const text = clean(lines.map((line) => line.runs.map((run) => run.text).join("")).join("\n"));
    const mediaFiles = Object.keys(zip.files).filter((name) => /^word\/media\//i.test(name) && !zip.files[name].dir);
    const images: ImageAsset[] = [];
    const seenImageData = new Set<string>();
    let skippedImages = 0;
    for (const mediaPath of mediaFiles) {
      const image = await compressImage(await zip.files[mediaPath].async("blob"), "Document image: " + mediaPath.split("/").pop());
      if (image && !seenImageData.has(image.data_uri)) { images.push(image); seenImageData.add(image.data_uri); }
      else skippedImages++;
      if (images.length >= 20) break;
    }
    const imageNote = skippedImages
      ? "\\nNote: " + skippedImages + " embedded image(s) were filtered or skipped (duplicates, tiny images, or unsupported formats)."
      : "";
    return text || images.length || skippedImages ? [{
      text: (text || (images.length ? "Document contains embedded images; OCR is not available." : "Document contains images that this browser cannot decode; OCR is not available.")) + imageNote,
      lines, location: "Document body", section: "Document body", images
    }] : [];
  }
  if (["xlsx","xls","csv"].includes(ext)) {
    const workbook = XLSX.read(await file.arrayBuffer(), { type: "array", cellDates: true });
    return workbook.SheetNames.map((name) => {
      const text = clean(XLSX.utils.sheet_to_csv(workbook.Sheets[name], { blankrows: false }));
      return { text, lines: text.split(/\r?\n/).map((line) => ({ runs: [{ text: line }] })), location: "Sheet: " + name, section: name };
    }).filter((section) => section.text);
  }
  if (["txt","md"].includes(ext)) {
    const text = clean(await file.text());
    return text ? [{ text, lines: text.split(/\r?\n/).map((line) => ({ runs: [{ text: line }] })), location: "Text", section: "Text" }] : [];
  }
  if (["html","htm"].includes(ext)) {
    const parsed = new DOMParser().parseFromString(await file.text(), "text/html");
    parsed.querySelectorAll("script,style,noscript").forEach((node) => node.remove());
    const text = clean(parsed.body.textContent || "");
    return text ? [{ text, lines: text.split(/\r?\n/).map((line) => ({ runs: [{ text: line }] })), location: "HTML content", section: "HTML content" }] : [];
  }
  throw new Error("This file type is not supported for browser-based extraction.");
}
type OcrResult = { processed:number; failed:number; skipped:number; characters:number };
async function extractOcrText(sections:Section[]):Promise<OcrResult> {
  const candidates=sections.flatMap((section,sectionIndex)=>(section.images||[]).map((image,imageIndex)=>({sectionIndex,imageIndex,image})));
  const result:OcrResult={processed:0,failed:0,skipped:0,characters:0};
  if(!candidates.length) return result;
  const maxImages=60;
  result.skipped=Math.max(0,candidates.length-maxImages);
  let worker:Awaited<ReturnType<typeof createWorker>>|null=null;
  try {
    worker=await createWorker("eng");
    for(const candidate of candidates.slice(0,maxImages)) {
      try {
        const recognized=await worker.recognize(candidate.image.data_uri);
        const text=clean(recognized.data.text||"");
        result.processed++;
        if(text.length>2) {
          const section=sections[candidate.sectionIndex];
          const label=candidate.image.alt||("Image "+(candidate.imageIndex+1));
          section.ocr_text=[section.ocr_text, "["+label+"]\n"+text].filter(Boolean).join("\n\n").slice(0,100000);
          result.characters+=text.length;
        }
      } catch { result.failed++; }
    }
  } catch {
    result.failed+=Math.min(candidates.length,maxImages);
  } finally {
    if(worker) await worker.terminate().catch(()=>undefined);
  }
  return result;
}
export default function Home() {
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [passwordIsDefault, setPasswordIsDefault] = useState(false);
  const [activeView, setActiveView] = useState<"library" | "presentations" | "settings">("library");
  const [maxUploadMb, setMaxUploadMb] = useState(50);
  const [password, setPassword] = useState("");
  const [documents, setDocuments] = useState<DocumentRow[]>([]);
  const [collections, setCollections] = useState<CollectionRow[]>([]);
  const [files, setFiles] = useState<File[]>([]);
  const [skipBackgroundImages, setSkipBackgroundImages] = useState(true);
  const [uploadLogs, setUploadLogs] = useState<string[]>([]);
  const [pendingConflicts, setPendingConflicts] = useState<DuplicateConflict[]>([]);
  const [resolvingConflicts, setResolvingConflicts] = useState(false);
  const [collection, setCollection] = useState("Unsorted");
  const [newCollection, setNewCollection] = useState("");
  const [showCreateCollection, setShowCreateCollection] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [query, setQuery] = useState("");
  const [processingId, setProcessingId] = useState("");
  const [diagnostics, setDiagnostics] = useState<any>(null);
  const [diagnosticsBusy, setDiagnosticsBusy] = useState(false);
  const [previewDocument, setPreviewDocument] = useState<DocumentRow | null>(null);
  const [previewSections, setPreviewSections] = useState<Section[]>([]);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState("");

  const loadCollections = useCallback(async () => {
    const response = await fetch("/api/collections", { cache: "no-store" });
    setCollections(await readJson<CollectionRow[]>(response));
  }, []);

  const loadDocuments = useCallback(async () => {
    const response = await fetch("/api/documents", { cache: "no-store" });
    if (response.status === 401) { setAuthenticated(false); return; }
    setDocuments(await readJson<DocumentRow[]>(response));
  }, []);

  useEffect(() => {
    if (authenticated && activeView === "library") {
      fetch("/api/settings", { cache: "no-store" }).then((response) => readJson<{ max_upload_mb?: number }>(response)).then((data) => { if (Number.isFinite(data.max_upload_mb) && Number(data.max_upload_mb) >= 1) setMaxUploadMb(Number(data.max_upload_mb)); }).catch(() => undefined);
    }
  }, [authenticated, activeView]);

  useEffect(() => {
    fetch("/api/session").then((response) => readJson<{ authenticated: boolean; password_is_default?: boolean }>(response)).then(async (data) => {
      setAuthenticated(Boolean(data.authenticated));
      setPasswordIsDefault(Boolean(data.password_is_default));
      if (data.authenticated) {
        try { await Promise.all([loadDocuments(), loadCollections()]); }
        catch (error) { setMessage(error instanceof Error ? error.message : "Could not load documents."); }
      }
    }).catch((error) => { setMessage(error instanceof Error ? "Session check failed. " + error.message : "Session check failed."); setAuthenticated(false); });
  }, [loadDocuments, loadCollections]);

  async function login(event: FormEvent) {
    event.preventDefault(); setBusy(true); setMessage("");
    try {
      const response = await fetch("/api/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password }) });
      const result = await readJson<{ authenticated?: boolean; password_is_default?: boolean }>(response);
      setAuthenticated(true); setPassword(""); setPasswordIsDefault(Boolean(result.password_is_default));
      await Promise.all([loadDocuments(), loadCollections()]);
    } catch (error) { setMessage(error instanceof Error ? error.message : "Login failed."); }
    finally { setBusy(false); }
  }

  function logUpload(entry: string) { setUploadLogs((current) => [...current, new Date().toLocaleTimeString() + " · " + entry].slice(-250)); }

  async function uploadOne(file: File, conflicts: DuplicateConflict[]): Promise<string> {
    if (file.size > maxUploadMb * 1024 * 1024) throw new Error("Maximum upload size is " + maxUploadMb + " MB.");
    const driveFileId=(file as File & {driveFileId?:string}).driveFileId;
    let stage = "Local file extraction";
    try {
      setMessage("Extracting " + file.name + " (" + formatBytes(file.size) + ") locally in your browser…");
      logUpload("Started extraction: " + file.name + " (" + formatBytes(file.size) + ").");
      const sections = await extractSections(file, { skipBackgroundImages });
      const extractedImages = sections.reduce((sum, section) => sum + (section.images?.length || 0), 0);
      logUpload("Extracted " + sections.length + " sections and " + extractedImages + " candidate images from " + file.name + ".");
      setMessage("Extracted document content. Running local OCR on embedded images in " + file.name + "…");
      const ocrResult = await extractOcrText(sections);
      const total = sections.reduce((sum, section) => sum + section.text.length + (section.ocr_text?.length || 0), 0);
      const imageBytes = sections.reduce((sum, section) => sum + (section.images || []).reduce((n, image) => n + image.data_uri.length, 0), 0);
      const skippedImageCount = sections.reduce((sum, section) => sum + Number(section.text.match(/Note: (\d+) embedded image\(s\) were skipped/)?.[1] || 0), 0);
      const imageWarning = skippedImageCount ? " " + skippedImageCount + " embedded image(s) skipped (unsupported browser format)." : "";
      const ocrWarning = ocrResult.failed || ocrResult.skipped ? " OCR: " + ocrResult.processed + " image(s) processed, " + ocrResult.failed + " failed, " + ocrResult.skipped + " skipped." : (ocrResult.processed ? " OCR: " + ocrResult.processed + " image(s) processed." : "");
      logUpload("OCR completed for " + file.name + ": " + ocrResult.processed + " processed, " + ocrResult.failed + " failed, " + ocrResult.skipped + " skipped; " + ocrResult.characters + " OCR characters.");
      logUpload("Compression summary for " + file.name + ": " + extractedImages + " images, " + formatBytes(imageBytes) + " combined image payload, " + formatBytes(total) + " extracted text/OCR characters.");
      if (!sections.length || total > 500_000) throw new Error("No usable content was found, or extracted text exceeds the 500,000-character indexing limit.");
      if (imageBytes > 4_500_000) throw new Error("Embedded images still exceed the 4.5 MB per-document image budget after advanced compression. Remove decorative images or split the document.");
      stage = "Saving document details to D1";
      setMessage("Saving " + file.name + " (" + formatBytes(file.size) + "); the original file stays on your device…");
      const checksum = await checksumFile(file);
      const indexingNotes = [skippedImageCount ? skippedImageCount + " embedded images skipped (unsupported formats or selected background/decorative content)" : "", ocrResult.failed ? ocrResult.failed + " OCR image(s) failed" : "", ocrResult.skipped ? ocrResult.skipped + " image(s) exceeded the OCR processing cap" : ""].filter(Boolean);
      const description = indexingNotes.length ? "Indexing notes: " + indexingNotes.join("; ") + "." : "All extracted text and supported images were submitted for indexing.";
      logUpload("Prepared indexing report for " + file.name + ": " + description);
      const response = await fetch("/api/upload", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ file_name: file.name, file_size_bytes: file.size, collection, checksum, description })
      });
      let passageCount = 0;
      if (response.status === 409) {
        const duplicateData = await response.json() as { error?: { duplicate?: { id: string; file_name: string } } };
        const duplicate = duplicateData.error?.duplicate;
        if (!duplicate?.id) throw new Error("A duplicate file was detected, but its existing document could not be identified.");
        conflicts.push({ file, duplicate, sections, checksum, description, collection, driveFileId, imageWarning, ocrWarning });
        logUpload("Duplicate conflict queued for end-of-batch review: " + file.name + " (existing: " + duplicate.file_name + ").");
        return "Duplicate detected and queued for review: " + file.name + ". No existing content has been changed.";
      } else {
        const data = await readJson<{ document: { id: string } }>(response);
        stage = "Indexing extracted text in D1";
        setMessage("Indexing " + file.name + " (" + formatBytes(file.size) + ") in D1…");
        const indexed = await fetch("/api/index", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ document_id: data.document.id, sections })
        });
        const result = await readJson<{ chunks?: number }>(indexed);
        logUpload("Indexing completed for " + file.name + ": " + (result.chunks || 0) + " searchable passages.");
        passageCount = result.chunks || 0;
        if (passageCount === 0) {
          const report = description + " No searchable text passages were generated; inspect the image inventory and OCR results. The document may still contain retrievable visual content.";
          await fetch("/api/documents/" + encodeURIComponent(data.document.id), { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ description: report.slice(0, 1000) }) });
        }
        if (driveFileId) await readJson(await fetch("/api/drive/attach",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({drive_file_id:driveFileId,document_id:data.document.id})}));
        await Promise.all([loadDocuments(), loadCollections()]);
        return "Indexed " + file.name + " (" + formatBytes(file.size) + " · " + passageCount + " searchable passages)." + imageWarning + ocrWarning;
      }
    } catch (error) {
      logUpload("FAILED " + file.name + ": " + (error instanceof Error ? error.message : "Unexpected error."));
      await loadDocuments().catch(() => undefined);
      throw new Error(stage + " failed for " + file.name + ": " + (error instanceof Error ? error.message : "Unexpected upload or indexing error."));
    }
  }

  async function upload(event: FormEvent) {
    event.preventDefault();
    if (!files.length || busy) return;
    setBusy(true);
    setUploadLogs([]);
    setProcessingId("upload");
    const results: string[] = [];
    const failedFiles: File[] = [];
    const conflicts: DuplicateConflict[] = [];
    try {
      for (let index = 0; index < files.length; index++) {
        const current = files[index];
        setMessage("Processing file " + (index + 1) + " of " + files.length + ": " + current.name + " (" + formatBytes(current.size) + ")");
        logUpload("Queue " + (index + 1) + "/" + files.length + ": " + current.name + ".");
        try {
          results.push(await uploadOne(current, conflicts));
        } catch (error) {
          failedFiles.push(current);
          results.push("Failed " + current.name + " (" + formatBytes(current.size) + "): " + (error instanceof Error ? error.message : "Unexpected error."));
        }
      }
      setFiles(failedFiles);
      setPendingConflicts(conflicts);
      await Promise.all([loadDocuments(), loadCollections()]);
      setMessage(results.join("\n"));
      logUpload("Upload queue finished: " + (files.length - failedFiles.length - conflicts.length) + " indexed, " + conflicts.length + " duplicate conflict(s) awaiting your decision, " + failedFiles.length + " failed.");
    } finally {
      setBusy(false);
      setProcessingId("");
    }
  }

  async function resolveDuplicateConflict(conflict: DuplicateConflict, strategy: "merge" | "replace") {
    setResolvingConflicts(true);
    setMessage("");
    try {
      const response = await fetch("/api/documents/" + encodeURIComponent(conflict.duplicate.id) + "/duplicate", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ sections: conflict.sections, strategy, file_name: conflict.file.name, file_size_bytes: conflict.file.size, checksum: conflict.checksum, collection: conflict.collection, description: conflict.description })
      });
      const result = await readJson<{ chunks?: number }>(response);
      if ((result.chunks || 0) === 0) {
        const report = conflict.description + " No searchable text passages were generated; inspect the image inventory and OCR results. The document may still contain retrievable visual content.";
        await fetch("/api/documents/" + encodeURIComponent(conflict.duplicate.id), { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ description: report.slice(0, 1000) }) });
      }
      if (conflict.driveFileId) await readJson(await fetch("/api/drive/attach", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ drive_file_id: conflict.driveFileId, document_id: conflict.duplicate.id }) }));
      setPendingConflicts(current => current.filter(item => item !== conflict));
      logUpload((strategy === "merge" ? "Merged " : "Replaced ") + conflict.file.name + " into " + conflict.duplicate.file_name + " (" + (result.chunks || 0) + " searchable passages).");
      await Promise.all([loadDocuments(), loadCollections()]);
      return true;
    } catch (error) {
      logUpload("Could not " + strategy + " duplicate " + conflict.file.name + ": " + (error instanceof Error ? error.message : "Unexpected error."));
      setMessage("Could not " + strategy + " " + conflict.file.name + ": " + (error instanceof Error ? error.message : "Unexpected error.") + " The conflict remains available for retry.");
      return false;
    } finally { setResolvingConflicts(false); }
  }

  async function resolveAllDuplicateConflicts(strategy: "merge" | "replace") {
    if (!pendingConflicts.length || resolvingConflicts) return;
    const confirmed = window.confirm(strategy === "merge"
      ? "Merge all " + pendingConflicts.length + " duplicate files into their existing documents? This keeps existing content and adds new content."
      : "Replace all " + pendingConflicts.length + " existing duplicate documents with the newly uploaded content? Existing indexed content will be replaced.");
    if (!confirmed) return;
    setResolvingConflicts(true);
    const queue = [...pendingConflicts];
    let completed = 0;
    for (const conflict of queue) {
      const ok = await resolveDuplicateConflict(conflict, strategy);
      if (!ok) break;
      completed++;
    }
    setResolvingConflicts(false);
    if (completed) setMessage(strategy === "merge" ? "Merged " + completed + " duplicate file(s)." : "Replaced " + completed + " duplicate file(s).");
  }

  async function openDocument(doc: DocumentRow) {
    setPreviewDocument(doc); setPreviewSections([]); setPreviewError(""); setPreviewBusy(true);
    try {
      const response = await fetch("/api/documents/" + encodeURIComponent(doc.id) + "/content", { cache: "no-store" });
      const data = await readJson<{ sections: Section[] }>(response);
      setPreviewSections(data.sections || []);
    } catch (error) {
      setPreviewError(error instanceof Error ? error.message : "Could not load the document preview.");
    } finally { setPreviewBusy(false); }
  }

  async function deleteDocument(documentId: string, fileName: string) {
    if (!window.confirm("Permanently delete " + fileName + " and all its indexed passages? This cannot be undone.")) return;
    setProcessingId(documentId); setMessage("");
    try {
      const response = await fetch("/api/documents/" + encodeURIComponent(documentId), { method: "DELETE" });
      await readJson(response);
      if (previewDocument?.id === documentId) setPreviewDocument(null);
      setMessage("Deleted " + fileName + ".");
      await loadDocuments();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not delete document."); }
    finally { setProcessingId(""); }
  }

  async function deleteCollection(collectionId: string, name: string) {
    if (name.toLowerCase() === "unsorted") return;
    const documentCount = documents.filter((doc) => doc.collection === name).length;
    const warning = "Permanently delete collection “" + name + "” and all " + documentCount + " document(s) inside it, including their indexed passages and stored images? The collection will be deleted after its contents. This cannot be undone.";
    if (!window.confirm(warning)) return;
    setProcessingId("collection:" + collectionId); setMessage("");
    try {
      const response = await fetch("/api/collections/" + encodeURIComponent(collectionId), { method: "DELETE" });
      const result = await readJson<{ documents_deleted?: number; collection_deleted?: boolean }>(response);
      setMessage("Deleted collection " + name + " and permanently deleted " + (result.documents_deleted || 0) + " document(s) with their indexed content.");
      if (collection === name) setCollection("Unsorted");
      await Promise.all([loadCollections(), loadDocuments()]);
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not delete collection."); }
    finally { setProcessingId(""); }
  }

  async function processDocument(documentId: string) {
    setProcessingId(documentId); setMessage("");
    try {
      const response = await fetch("/api/process", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ document_id: documentId }) });
      await readJson(response);
      setMessage("Document re-indexed successfully."); await loadDocuments();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Indexing failed.");
      await loadDocuments().catch(() => undefined);
    } finally { setProcessingId(""); }
  }

  async function createCollection(event: FormEvent) {
    event.preventDefault();
    const name = newCollection.trim();
    if (!name) return;
    setBusy(true); setMessage("");
    try {
      const response = await fetch("/api/collections", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
      const created = await readJson<CollectionRow>(response);
      await loadCollections();
      setCollection(created.name); setNewCollection(""); setShowCreateCollection(false);
      setMessage("Collection created: " + created.name);
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not create collection."); }
    finally { setBusy(false); }
  }

  async function runDiagnostics() {
    setDiagnosticsBusy(true);
    setDiagnostics(null);
    try {
      const response = await fetch("/api/diagnostics", { cache: "no-store" });
      setDiagnostics(await readJson<any>(response, true));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Diagnostics could not be completed.");
    } finally { setDiagnosticsBusy(false); }
  }

  async function logout() {
    await fetch("/api/session", { method: "DELETE" }); setAuthenticated(false); setDocuments([]);
  }
  const filtered = documents.filter((doc) => (doc.title + " " + doc.file_name + " " + doc.collection + " " + doc.status).toLowerCase().includes(query.toLowerCase()));

  if (authenticated === null) return <main className="shell"><div className="panel">Loading ContextForge…</div></main>;
  if (!authenticated) return (
    <main className="shell loginShell">
      <div className="brand">◈ ContextForge</div>
      <section className="panel loginPanel">
        <p className="eyebrow">PRIVATE STUDY LIBRARY</p><h1>Welcome back.</h1>
        <p className="muted">Sign in to manage your study materials and document index.</p>
        <form onSubmit={login} className="stack">
          <label htmlFor="password">Dashboard password</label>
          <input id="password" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required />
          <button disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
        </form>
        {message && <p className="notice">{message}</p>}
        <p className="small muted">Initial password: admin (unless overridden by the DASHBOARD_PASSWORD Worker variable). For security, change the default password after signing in.</p>
      </section>
    </main>
  );

  if (activeView === "settings") return <SettingsPanel onLibrary={() => setActiveView("library")} onPresentations={() => setActiveView("presentations")} onLogout={logout} forcePasswordChange={false} suggestDefaultPassword={passwordIsDefault} />;

  if (activeView === "presentations") return (
    <main className="shell">
      <header className="topbar">
        <a className="brandLink" href="/" aria-label="ContextForge home"><span className="brandMark">CF</span><span className="brandText">ContextForge</span></a>
        <button className="secondary presentationNavButton" onClick={() => setActiveView("library")}>Study library</button>
        <button className="secondary presentationNavButton" onClick={() => setActiveView("settings")}>Settings</button>
        <button className="logoutButton" onClick={logout}><span aria-hidden="true">↗</span> Sign out</button>
      </header>
      {passwordIsDefault && <section className="notice" role="status">Security recommendation: your dashboard is still using the default password <strong>admin</strong>. Change it in Settings → Dashboard password.</section>}
      <PresentationLibrary />
      <footer className="footer"><span>ContextForge · AI-authored presentation storage and viewer.</span><a href="/mcp" target="_blank" rel="noreferrer">MCP endpoint ↗</a></footer>
    </main>
  );

  return (
    <main className="shell">
      <header className="topbar">
        <a className="brandLink" href="/" aria-label="ContextForge home"><span className="brandMark">CF</span><span className="brandText">ContextForge</span></a>
        <button className="secondary presentationNavButton" onClick={() => setActiveView("presentations")}>Presentations</button>
        <button className="secondary presentationNavButton" onClick={() => setActiveView("settings")}>Settings</button>
        <button className="logoutButton" onClick={logout}><span aria-hidden="true">↗</span> Sign out</button>
      </header>
      {passwordIsDefault && <section className="notice" role="status">Security recommendation: your dashboard is still using the default password <strong>admin</strong>. Change it in Settings → Dashboard password.</section>}
      <GoogleDrivePanel onFile={(selected) => { setFiles((current) => [...current, selected]); setMessage("Added " + selected.name + " to the upload queue."); }} busy={busy} />
      <section className="panel addPanel">
        <form onSubmit={upload} className="uploadGrid">
          <label className="filePicker">
            <span>{files.length ? files.length + " file(s) selected · " + formatBytes(files.reduce((sum, item) => sum + item.size, 0)) + " total · " + files.map((item) => item.name).join(", ") : "Choose one or more PDF, PPTX, DOCX, image, spreadsheet or text files"}</span>
            <input type="file" multiple accept=".pdf,.pptx,.docx,.xlsx,.xls,.csv,.txt,.md,.html,.htm,.jpg,.jpeg,.png,.webp,.gif" onChange={(event) => setFiles(Array.from(event.target.files || []))} />
          </label>
          <select aria-label="Collection" value={collection} onChange={(event) => setCollection(event.target.value)}>{collections.map((item) => <option key={item.id} value={item.name}>{item.name}</option>)}</select>
          <button disabled={busy || !files.length || !collections.length}>{busy ? "Processing…" : "Extract and index " + (files.length ? files.length + " file(s)" : "")}</button>
        </form>
        <p className="small muted">Maximum local file size: {maxUploadMb} MB; extracted text/OCR limit: 500,000 characters; compressed images: up to 4.5 MB per document. The original file stays in your browser. Images are resized and adaptively JPEG-compressed before indexing. English OCR processes up to 60 images per file.</p>
        <label className="small uploadOption"><input type="checkbox" checked={skipBackgroundImages} onChange={(event) => setSkipBackgroundImages(event.target.checked)} /> Skip PowerPoint slide-background images (usually decorative). Disable this to preserve all background images.</label>
      </section>
      {message && <section className="notice" aria-live="polite"><strong>Upload &amp; indexing status</strong><p>{message}</p></section>}
      {pendingConflicts.length > 0 && <section className="panel conflictPanel">
        <div className="conflictHeader">
          <div><strong>Duplicate conflicts · {pendingConflicts.length} awaiting decision</strong><p className="small muted">The upload queue has finished. Choose how each duplicate should be handled. No existing document is changed until you decide.</p></div>
          <div className="conflictBulkActions">
            <button type="button" disabled={resolvingConflicts} onClick={() => resolveAllDuplicateConflicts("merge")}>{resolvingConflicts ? "Processing…" : "Merge all"}</button>
            <button type="button" className="dangerButton" disabled={resolvingConflicts} onClick={() => resolveAllDuplicateConflicts("replace")}>Replace all</button>
          </div>
        </div>
        <div className="conflictList">{pendingConflicts.map((conflict,index) => <article className="conflictRow" key={conflict.duplicate.id + ":" + conflict.file.name + ":" + index}>
          <div><strong>{conflict.file.name}</strong><span className="small muted">Already in library as: {conflict.duplicate.file_name} · {formatBytes(conflict.file.size)}</span></div>
          <div className="conflictActions">
            <button type="button" className="secondary" disabled={resolvingConflicts} onClick={() => resolveDuplicateConflict(conflict,"merge")}>Merge</button>
            <button type="button" className="dangerButton" disabled={resolvingConflicts} onClick={() => resolveDuplicateConflict(conflict,"replace")}>Replace</button>
          </div>
        </article>)}</div>
      </section>}
      {uploadLogs.length > 0 && <section className="uploadLog panel"><div className="uploadLogHeader"><strong>File processing log</strong><button type="button" className="miniButton" onClick={() => setUploadLogs([])}>Clear log</button></div><ol>{uploadLogs.map((entry,index) => <li key={index}>{entry}</li>)}</ol></section>}
      <section className="librarySection">
        <div className="libraryToolbar">
          <div className="toolbar">
            <button className="secondary" onClick={() => setShowCreateCollection((value) => !value)}>Create collection</button>
            <button className="secondary" onClick={() => Promise.all([loadDocuments(), loadCollections()]).catch((error) => setMessage(error.message))}>Refresh</button>
            <button className="secondary" disabled={diagnosticsBusy} onClick={runDiagnostics}>{diagnosticsBusy ? "Checking…" : "Run diagnostics"}</button>
          </div>
        </div>
        {showCreateCollection && <form className="createCollection" onSubmit={createCollection}>
          <input aria-label="New collection name" value={newCollection} onChange={(event) => setNewCollection(event.target.value)} placeholder="New collection name" maxLength={100} required />
          <button disabled={busy || !newCollection.trim()}>{busy ? "Creating…" : "Create"}</button>
          <button type="button" className="secondary" onClick={() => { setShowCreateCollection(false); setNewCollection(""); }}>Cancel</button>
        </form>}
        {diagnostics && <section className={"diagnostics " + (diagnostics.status === "ok" ? "healthy" : "degraded")} aria-live="polite"><strong>System diagnostics: {diagnostics.status || "error"}</strong><p>{diagnostics.action || "Diagnostic check completed."}</p>{diagnostics.missing_tables?.length > 0 && <p>Missing tables: {diagnostics.missing_tables.join(", ")}</p>}{diagnostics.present_tables && <p>Detected tables: {diagnostics.present_tables.join(", ")}</p>}{diagnostics.content_inventory && <p>Content inventory: {diagnostics.content_inventory.documents} documents · {diagnostics.content_inventory.total_sections} sections · {diagnostics.content_inventory.searchable_passages} searchable passages · {diagnostics.content_inventory.total_images} images · {diagnostics.content_inventory.image_only_sections} image-only sections · {diagnostics.content_inventory.ocr_sections} OCR sections.</p>}{diagnostics.request_id && <p>Request ID: {diagnostics.request_id}</p>}</section>}
        <input className="searchInput" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Filter by title, collection or status…" />
        <div className="collectionGroups">
          {collections.map((item) => {
            const items = filtered.filter((doc) => doc.collection === item.name);
            return <details className="collectionGroup" key={item.id} open>
              <summary><span>{item.name}</span><span className="count">{items.length}</span></summary>
              {item.name.toLowerCase() !== "unsorted" && <div className="collectionTools"><button type="button" className="miniButton dangerButton" disabled={processingId === "collection:" + item.id} onClick={() => deleteCollection(item.id, item.name)}>{processingId === "collection:" + item.id ? "Deleting…" : "Delete collection"}</button></div>}
              <div className="documentList">{items.map((doc) => (
                <article className="documentRow" key={doc.id}>
                  <div className="fileIcon">▤</div>
                  <div className="documentInfo"><button type="button" className="fileNameButton" onClick={() => openDocument(doc)}>{doc.file_name}</button><span className="muted small">{formatBytes(doc.file_size_bytes) + (doc.passage_count != null ? " · " + doc.passage_count + " searchable passages" : "")}</span>{doc.description && <span className="small muted">{doc.description}</span>}{doc.error_message && <span className="errorText">{doc.error_message}</span>}</div>
                  <div className="documentActions">{doc.status !== "indexed" && doc.status !== "processing" && <button className="miniButton" disabled={processingId === doc.id || busy} onClick={() => processDocument(doc.id)}>{processingId === doc.id ? "Indexing…" : "Index now"}</button>}<span className={"status " + doc.status}>{doc.status}</span><button type="button" className="miniButton dangerButton" disabled={processingId === doc.id} onClick={() => deleteDocument(doc.id, doc.file_name)}>{processingId === doc.id ? "Deleting…" : "Delete"}</button></div>
                </article>
              ))}</div>
            </details>;
          })}
          {filtered.some((doc) => !collections.some((item) => item.name === doc.collection)) && <details className="collectionGroup" open>
            <summary><span>Other</span><span className="count">{filtered.filter((doc) => !collections.some((item) => item.name === doc.collection)).length}</span></summary>
            <div className="documentList">{filtered.filter((doc) => !collections.some((item) => item.name === doc.collection)).map((doc) => <article className="documentRow" key={doc.id}><div className="fileIcon">▤</div><div className="documentInfo"><button type="button" className="fileNameButton" onClick={() => openDocument(doc)}>{doc.file_name}</button><span className="muted small">{formatBytes(doc.file_size_bytes)} · {doc.passage_count ?? 0} searchable passages · {doc.collection}</span></div><div className="documentActions"><span className={"status " + doc.status}>{doc.status}</span><button type="button" className="miniButton dangerButton" disabled={processingId === doc.id} onClick={() => deleteDocument(doc.id, doc.file_name)}>{processingId === doc.id ? "Deleting…" : "Delete"}</button></div></article>)}</div>
          </details>}
          {filtered.length === 0 && <div className="empty">No documents found.</div>}
        </div>
      </section>
      {previewDocument && <div className="previewBackdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setPreviewDocument(null); }}><section className="previewDialog" role="dialog" aria-modal="true" aria-label={"Preview " + previewDocument.file_name}><header className="previewHeader"><div className="previewHeading"><span className="previewKicker">DOCUMENT PREVIEW</span><h2>{previewDocument.file_name}</h2><span className="muted small">{previewDocument.collection} · {formatBytes(previewDocument.file_size_bytes)}</span></div><div className="previewHeaderActions"><button type="button" className="miniButton dangerButton" disabled={processingId === previewDocument.id} onClick={() => deleteDocument(previewDocument.id, previewDocument.file_name)}>{processingId === previewDocument.id ? "Deleting…" : "Delete document"}</button><button type="button" className="previewClose" onClick={() => setPreviewDocument(null)} aria-label="Close preview">×</button></div></header><div className="previewBody">{previewBusy ? <div className="empty">Loading document content…</div> : previewError ? <div className="notice">{previewError}</div> : previewSections.length ? previewSections.map((section, index) => <article className="previewSection" key={index}><div className="previewLocation">{section.location}</div>{section.lines?.length ? <div className="previewRichText">{section.lines.map((line, lineIndex) => <div className="previewLine" key={lineIndex}>{line.runs.map((run, runIndex) => <span key={runIndex} style={{fontWeight:run.bold?700:undefined,fontStyle:run.italic?"italic":undefined,textDecoration:run.underline?"underline":undefined,fontSize:run.fontSize?run.fontSize+"pt":undefined,fontFamily:run.fontFamily,color:run.color}}>{run.text}</span>)}</div>)}</div> : <p>{section.text}</p>}{section.ocr_text && <div className="previewOcr"><strong>OCR text</strong><p>{section.ocr_text}</p></div>}{section.images?.map((image, imageIndex) => <img className="previewImage" key={imageIndex} src={image.data_uri} alt={image.alt} loading="lazy" />)}</article>) : <div className="empty">No extracted text is available for this document. Re-upload it to extract and index its contents.</div>}</div></section></div>}
      <footer className="footer"><span>ContextForge · Original files stay on your device; indexed text is stored in D1.</span><a href="/mcp" target="_blank" rel="noreferrer">MCP endpoint ↗</a></footer>
    </main>
  );
}
