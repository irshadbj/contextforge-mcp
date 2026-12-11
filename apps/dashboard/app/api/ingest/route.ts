import { NextRequest, NextResponse } from "next/server";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { PDFParse } from "pdf-parse";
import mammoth from "mammoth";
import JSZip from "jszip";
import * as XLSX from "xlsx";

export const runtime = "nodejs";
export const maxDuration = 60;

type SourceSection = {
  text: string;
  location: string;
  page?: number;
  slide?: number;
  section?: string;
};

type ChunkRow = {
  document_id: string;
  chunk_index: number;
  content: string;
  location_label: string;
  page_number: number | null;
  slide_number: number | null;
  section_title: string | null;
  citation: string;
  embedding: number[];
};

function json(data: unknown, status = 200) {
  return NextResponse.json(data, { status });
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error("Missing server environment variable: " + name);
  return value;
}

function decodeXml(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function cleanText(value: string): string {
  return value
    .replace(/\r/g, "")
    .replace(/[\t ]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function extractPdf(buffer: Buffer): Promise<SourceSection[]> {
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  try {
    const result = await parser.getText();
    return result.pages.map((page) => ({
      text: cleanText(page.text),
      location: "Page " + page.num,
      page: page.num
    })).filter((page) => page.text.length > 0);
  } finally {
    await parser.destroy();
  }
}

async function extractPptx(buffer: Buffer): Promise<SourceSection[]> {
  const zip = await JSZip.loadAsync(buffer);
  const slidePaths = Object.keys(zip.files)
    .filter((path) => /^ppt\/slides\/slide\d+\.xml$/.test(path))
    .sort((a, b) => Number(a.match(/slide(\d+)/)?.[1]) - Number(b.match(/slide(\d+)/)?.[1]));
  const sections: SourceSection[] = [];
  for (const path of slidePaths) {
    const xml = await zip.file(path)!.async("text");
    const values = [...xml.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g)].map((match) => decodeXml(match[1]));
    const slide = Number(path.match(/slide(\d+)/)?.[1]);
    const text = cleanText(values.join(" "));
    if (text) sections.push({ text, location: "Slide " + slide, slide });
  }
  return sections;
}

async function extractDocx(buffer: Buffer): Promise<SourceSection[]> {
  const result = await mammoth.extractRawText({ buffer });
  const text = cleanText(result.value);
  return text ? [{ text, location: "Document body", section: "Document body" }] : [];
}

function extractSpreadsheet(buffer: Buffer): SourceSection[] {
  const workbook = XLSX.read(buffer, { type: "buffer", cellDates: true });
  const sections: SourceSection[] = [];
  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    const text = cleanText(XLSX.utils.sheet_to_csv(sheet, { blankrows: false }));
    if (text) sections.push({ text, location: "Sheet: " + sheetName, section: sheetName });
  }
  return sections;
}

async function extractSections(buffer: Buffer, fileName: string): Promise<SourceSection[]> {
  const ext = fileName.split(".").pop()?.toLowerCase() || "";
  if (ext === "pdf") return extractPdf(buffer);
  if (ext === "pptx") return extractPptx(buffer);
  if (ext === "docx") return extractDocx(buffer);
  if (ext === "xlsx" || ext === "xls" || ext === "csv") return extractSpreadsheet(buffer);
  if (ext === "txt" || ext === "md") {
    const text = cleanText(buffer.toString("utf8"));
    return text ? [{ text, location: "Text", section: "Text" }] : [];
  }
  if (ext === "html" || ext === "htm") {
    const html = buffer.toString("utf8")
      .replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<\/(p|div|h[1-6]|li|tr|section|article)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">");
    const text = cleanText(html);
    return text ? [{ text, location: "HTML content", section: "HTML content" }] : [];
  }
  if (ext === "doc" || ext === "ppt") {
    throw new Error("Legacy binary ." + ext + " files are not supported by this extractor. Save as ." + (ext === "doc" ? "docx" : "pptx") + " and upload again.");
  }
  if (ext === "jpg" || ext === "jpeg" || ext === "png") {
    throw new Error("Image uploaded. OCR is not configured yet; add an OCR provider before indexing image-only study materials.");
  }
  throw new Error("Unsupported document format: ." + ext);
}

function splitIntoChunks(sections: SourceSection[], documentId: string, title: string): Omit<ChunkRow, "embedding">[] {
  const rows: Omit<ChunkRow, "embedding">[] = [];
  const maxChars = 3600;
  const overlap = 350;
  for (const section of sections) {
    const text = section.text;
    let start = 0;
    while (start < text.length) {
      let end = Math.min(start + maxChars, text.length);
      if (end < text.length) {
        const boundary = text.lastIndexOf("\n", end);
        if (boundary > start + Math.floor(maxChars * 0.6)) end = boundary;
      }
      const content = text.slice(start, end).trim();
      if (content.length > 40) {
        const location = section.location;
        rows.push({
          document_id: documentId,
          chunk_index: rows.length,
          content,
          location_label: location,
          page_number: section.page ?? null,
          slide_number: section.slide ?? null,
          section_title: section.section ?? null,
          citation: title + " — " + location
        });
      }
      if (end >= text.length) break;
      start = Math.max(start + 1, end - overlap);
    }
  }
  return rows;
}

async function createEmbeddings(texts: string[]): Promise<number[][]> {
  const response = await fetch("https://api.openai.com/v1/embeddings", {
    method: "POST",
    headers: {
      authorization: "Bearer " + env("OPENAI_API_KEY"),
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: process.env.EMBEDDING_MODEL || "text-embedding-3-small",
      input: texts,
      encoding_format: "float"
    })
  });
  if (!response.ok) throw new Error("Embedding request failed (" + response.status + "): " + (await response.text()).slice(0, 500));
  const result = await response.json() as { data: Array<{ index: number; embedding: number[] }> };
  return result.data.sort((a, b) => a.index - b.index).map((item) => item.embedding);
}

async function supabaseRequest(path: string, init: RequestInit = {}) {
  const base = env("SUPABASE_URL").replace(/\/$/, "");
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  const response = await fetch(base + "/rest/v1/" + path, {
    ...init,
    headers: {
      apikey: key,
      authorization: "Bearer " + key,
      "content-type": "application/json",
      ...(init.headers || {})
    },
    cache: "no-store"
  });
  if (!response.ok) throw new Error("Supabase request failed (" + response.status + "): " + (await response.text()).slice(0, 800));
  if (response.status === 204) return null;
  return response.json();
}

async function updateDocument(documentId: string, values: Record<string, unknown>) {
  await supabaseRequest("documents?id=eq." + encodeURIComponent(documentId), {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify(values)
  });
}

async function processDocument(documentId: string) {
  const rows = await supabaseRequest(
    "documents?id=eq." + encodeURIComponent(documentId) +
    "&select=id,title,file_name,storage_key,mime_type,status"
  ) as Array<Record<string, unknown>>;
  const document = rows[0];
  if (!document) throw new Error("Document not found.");
  if (typeof document.storage_key !== "string" || typeof document.file_name !== "string") {
    throw new Error("Document storage metadata is incomplete.");
  }

  const previousStatus = String(document.status || "uploaded");
  const jobId = crypto.randomUUID();
  await updateDocument(documentId, { status: "processing", error_message: null });
  const s3 = new S3Client({
    region: "auto",
    endpoint: "https://" + env("R2_ACCOUNT_ID") + ".r2.cloudflarestorage.com",
    forcePathStyle: true,
    credentials: {
      accessKeyId: env("R2_ACCESS_KEY_ID"),
      secretAccessKey: env("R2_SECRET_ACCESS_KEY")
    }
  });

  try {
    const object = await s3.send(new GetObjectCommand({
      Bucket: process.env.R2_BUCKET_NAME || "contextforge-materials",
      Key: document.storage_key
    }));
    if (!object.Body) throw new Error("R2 returned an empty object.");
    const bytes = await object.Body.transformToByteArray();
    const buffer = Buffer.from(bytes);
    const sections = await extractSections(buffer, document.file_name);
    if (!sections.length) {
      throw new Error("No selectable text was extracted. This may be a scanned PDF; OCR is required.");
    }

    const chunks = splitIntoChunks(sections, documentId, String(document.title || document.file_name));
    if (!chunks.length) throw new Error("No usable text chunks were produced.");

    const batchSize = 48;
    for (let offset = 0; offset < chunks.length; offset += batchSize) {
      const batch = chunks.slice(offset, offset + batchSize);
      const embeddings = await createEmbeddings(batch.map((chunk) => chunk.content));
      if (embeddings.some((embedding) => embedding.length !== 1536)) {
        throw new Error("Embedding dimension mismatch. The database expects 1536 dimensions.");
      }
      const records = batch.map((chunk, index) => ({ ...chunk, job_id: jobId, embedding: embeddings[index] }));
      await supabaseRequest("knowledge_chunks_staging", {
        method: "POST",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify(records)
      });
    }

    await supabaseRequest("rpc/replace_knowledge_chunks", {
      method: "POST",
      body: JSON.stringify({ p_document_id: documentId, p_job_id: jobId })
    });

    const extractedText = sections.map((section) => "[" + section.location + "]\n" + section.text).join("\n\n");
    await updateDocument(documentId, {
      status: "indexed",
      extracted_text: extractedText.slice(0, 2_000_000),
      error_message: null,
      updated_at: new Date().toISOString()
    });
    return {
      document_id: documentId,
      status: "indexed",
      sections: sections.length,
      chunks: chunks.length,
      extracted_characters: extractedText.length
    };
  } catch (error) {
    await supabaseRequest("knowledge_chunks_staging?job_id=eq." + encodeURIComponent(jobId) + "&document_id=eq." + encodeURIComponent(documentId), {
      method: "DELETE",
      headers: { Prefer: "return=minimal" }
    }).catch(() => null);
    await updateDocument(documentId, {
      status: previousStatus === "indexed" ? "indexed" : "failed",
      error_message: error instanceof Error ? error.message.slice(0, 1500) : "Document ingestion failed.",
      updated_at: new Date().toISOString()
    });
    throw error;
  } finally {
    s3.destroy();
  }
}

export async function POST(request: NextRequest) {
  const secret = process.env.INGESTION_SECRET;
  const authorization = request.headers.get("authorization") || "";
  if (!secret || authorization !== "Bearer " + secret) return json({ error: "Unauthorized" }, 401);

  let body: { document_id?: string };
  try {
    body = await request.json();
  } catch {
    return json({ error: "Request body must be valid JSON." }, 400);
  }
  if (!body.document_id || !/^[0-9a-f-]{36}$/i.test(body.document_id)) {
    return json({ error: "A valid document_id UUID is required." }, 400);
  }

  try {
    const result = await processDocument(body.document_id);
    return json(result);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Ingestion failed." }, 500);
  }
}
