import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

interface Env {
  MATERIALS: R2Bucket;
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  ADMIN_API_KEY: string;
  OPENAI_API_KEY?: string;
  EMBEDDING_MODEL?: string;
  INGESTION_URL?: string;
  INGESTION_SECRET?: string;
  APP_NAME?: string;
  MAX_UPLOAD_MB?: string;
}

const allowedExtensions = new Set([
  "pdf", "ppt", "pptx", "doc", "docx", "txt", "md", "html",
  "csv", "xls", "xlsx", "jpg", "jpeg", "png"
]);

const mimeTypes: Record<string, string> = {
  pdf: "application/pdf",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv",
  txt: "text/plain",
  md: "text/markdown",
  html: "text/html",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png"
};

async function hasExpectedFileSignature(file: File, extension: string): Promise<boolean> {
  const bytes = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  const startsWith = (signature: number[]) => signature.every((value, index) => bytes[index] === value);
  if (extension === "pdf") return new TextDecoder().decode(bytes.slice(0, 5)) === "%PDF-";
  if (["pptx", "docx", "xlsx"].includes(extension)) return startsWith([0x50, 0x4b, 0x03, 0x04]);
  if (["ppt", "doc", "xls"].includes(extension)) return startsWith([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  if (extension === "png") return startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (extension === "jpg" || extension === "jpeg") return startsWith([0xff, 0xd8, 0xff]);
  return !bytes.includes(0);
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

function authorized(request: Request, env: Env): boolean {
  const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  return Boolean(env.ADMIN_API_KEY && supplied && supplied === env.ADMIN_API_KEY);
}

async function supabase(env: Env, path: string, init: RequestInit = {}) {
  const response = await fetch(env.SUPABASE_URL.replace(/\/$/, "") + "/rest/v1/" + path, {
    ...init,
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY,
      "content-type": "application/json",
      ...(init.headers || {})
    }
  });
  if (!response.ok) throw new Error("Database request failed (" + response.status + "): " + (await response.text()).slice(0, 800));
  return response.status === 204 ? null : response.json();
}

async function embedQuery(env: Env, text: string): Promise<number[] | null> {
  if (!env.OPENAI_API_KEY) return null;
  const response = await fetch("https://api.openai.com/v1/embeddings", {
    method: "POST",
    headers: {
      authorization: "Bearer " + env.OPENAI_API_KEY,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: env.EMBEDDING_MODEL || "text-embedding-3-small",
      input: text,
      encoding_format: "float"
    })
  });
  if (!response.ok) throw new Error("Embedding request failed (" + response.status + ").");
  const result = await response.json() as { data: Array<{ embedding: number[] }> };
  const embedding = result.data?.[0]?.embedding;
  if (!embedding || embedding.length !== 1536) throw new Error("Unexpected embedding dimensions.");
  return embedding;
}

async function searchChunks(env: Env, query: string, limit: number) {
  const embedding = await embedQuery(env, query);
  if (embedding) {
    return await supabase(env, "rpc/search_knowledge_hybrid", {
      method: "POST",
      body: JSON.stringify({
        search_query: query,
        query_embedding: embedding,
        result_limit: limit
      })
    });
  }
  return await supabase(env, "rpc/search_knowledge_chunks", {
    method: "POST",
    body: JSON.stringify({ search_query: query, result_limit: limit })
  });
}

function createMcpServer(env: Env) {
  const server = new McpServer({
    name: env.APP_NAME || "ContextForge MCP",
    version: "0.2.0"
  });

  server.registerTool(
    "search_knowledge",
    {
      description: "Search indexed study materials using hybrid semantic and full-text relevance. Returns passages with document, page/slide, and source metadata.",
      inputSchema: z.object({
        query: z.string().min(2).max(1000),
        limit: z.number().int().min(1).max(20).optional()
      })
    },
    async ({ query, limit }) => {
      const rows = await searchChunks(env, query, limit ?? 8);
      return { content: [{ type: "text", text: JSON.stringify({ query, results: rows }, null, 2) }] };
    }
  );

  server.registerTool(
    "list_knowledge_documents",
    {
      description: "List study documents and their indexing status. Discover available books, lecture notes, presentations, and references.",
      inputSchema: z.object({
        collection: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional()
      })
    },
    async ({ collection, limit }) => {
      const params = new URLSearchParams({
        select: "id,title,file_name,mime_type,file_size_bytes,status,collection,created_at,error_message",
        order: "created_at.desc",
        limit: String(limit ?? 30)
      });
      if (collection) params.set("collection", "eq." + collection);
      const rows = await supabase(env, "documents?" + params.toString());
      return { content: [{ type: "text", text: JSON.stringify(rows, null, 2) }] };
    }
  );

  server.registerTool(
    "get_document",
    {
      description: "Get metadata and indexing status for one study document by its UUID.",
      inputSchema: z.object({ document_id: z.string().uuid() })
    },
    async ({ document_id }) => {
      const rows = await supabase(env, "documents?id=eq." + document_id + "&select=id,title,file_name,mime_type,file_size_bytes,status,collection,description,error_message,created_at");
      return { content: [{ type: "text", text: JSON.stringify(rows, null, 2) }] };
    }
  );

  server.registerTool(
    "get_study_context",
    {
      description: "Retrieve a compact, source-grounded context pack for a topic, including page/slide source locations.",
      inputSchema: z.object({
        topic: z.string().min(2).max(1000),
        limit: z.number().int().min(1).max(15).optional()
      })
    },
    async ({ topic, limit }) => {
      const rows = await searchChunks(env, topic, limit ?? 10) as Array<Record<string, unknown>>;
      const sources = rows.map((row, i) => ({
        source_number: i + 1,
        document: row.document_title,
        location: row.location_label,
        passage: row.content,
        citation: row.citation
      }));
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            topic,
            instruction: "Ground claims in the supplied passages. Cite document and page/slide where available. Identify missing evidence rather than inventing details.",
            sources
          }, null, 2)
        }]
      };
    }
  );

  server.registerTool(
    "list_collections",
    {
      description: "List available study-material collections.",
      inputSchema: z.object({})
    },
    async () => {
      const rows = await supabase(env, "collections?select=id,name,description,created_at&order=name.asc");
      return { content: [{ type: "text", text: JSON.stringify(rows, null, 2) }] };
    }
  );

  server.registerTool(
    "process_document",
    {
      description: "Start document extraction, chunking, and embedding for a previously uploaded document.",
      inputSchema: z.object({ document_id: z.string().uuid() })
    },
    async ({ document_id }) => {
      if (!env.INGESTION_URL || !env.INGESTION_SECRET) {
        return {
          isError: true,
          content: [{ type: "text", text: "Ingestion is not configured. Set INGESTION_URL and INGESTION_SECRET on the Worker." }]
        };
      }
      const response = await fetch(env.INGESTION_URL, {
        method: "POST",
        headers: {
          authorization: "Bearer " + env.INGESTION_SECRET,
          "content-type": "application/json"
        },
        body: JSON.stringify({ document_id })
      });
      const result = await response.text();
      return {
        isError: !response.ok,
        content: [{ type: "text", text: result }]
      };
    }
  );

  return server;
}

async function handleUpload(request: Request, env: Env): Promise<Response> {
  if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401);
  const form = await request.formData();
  const file = form.get("file") as File | null;
  if (!file || typeof file !== "object") return json({ error: "Expected multipart field named 'file'." }, 400);

  const configuredMaxMb = Number(env.MAX_UPLOAD_MB || 25);
  const maxBytes = (Number.isFinite(configuredMaxMb) && configuredMaxMb > 0 ? configuredMaxMb : 25) * 1024 * 1024;
  if (file.size < 1 || file.size > maxBytes) return json({ error: "File exceeds the configured upload limit." }, 413);
  const extension = file.name.split(".").pop()?.toLowerCase() || "";
  if (!allowedExtensions.has(extension)) return json({ error: "Unsupported file extension." }, 415);
  if (!(await hasExpectedFileSignature(file, extension))) {
    return json({ error: "File contents do not match the selected file extension." }, 415);
  }

  const id = crypto.randomUUID();
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 180);
  const key = "uploads/" + id + "/" + safeName;
  await env.MATERIALS.put(key, file.stream(), {
    httpMetadata: { contentType: mimeTypes[extension] || "application/octet-stream" },
    customMetadata: { originalName: file.name, documentId: id }
  });

  try {
    const inserted = await supabase(env, "documents", {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        id,
        title: file.name.replace(/\.[^.]+$/, ""),
        file_name: file.name,
        storage_key: key,
        mime_type: mimeTypes[extension] || "application/octet-stream",
        file_size_bytes: file.size,
        status: "uploaded",
        collection: String(form.get("collection") || "Unsorted").slice(0, 100)
      })
    });
    return json({
      document: Array.isArray(inserted) ? inserted[0] : inserted,
      message: "Original file stored. Call the process_document MCP tool with the returned UUID to extract and index it."
    }, 201);
  } catch (error) {
    await env.MATERIALS.delete(key);
    return json({ error: error instanceof Error ? error.message : "Could not save document metadata." }, 500);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ status: "ok", service: "ContextForge MCP", version: "0.2.0" });
    }
    if (url.pathname === "/api/upload" && request.method === "POST") {
      return handleUpload(request, env);
    }
    if (url.pathname === "/mcp") {
      if (!["POST", "GET", "DELETE"].includes(request.method)) return json({ error: "Method not allowed" }, 405);
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401);
      const handler = createMcpHandler(() => createMcpServer(env));
      return handler.fetch(request);
    }
    return json({ error: "Not found" }, 404);
  }
};
