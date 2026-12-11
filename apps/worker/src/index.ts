import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

interface Env {
  MATERIALS: R2Bucket;
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  ADMIN_API_KEY: string;
  APP_NAME?: string;
  MAX_UPLOAD_MB?: string;
}

const allowedExtensions = new Set([
  "pdf", "ppt", "pptx", "doc", "docx", "txt", "md", "html",
  "csv", "xls", "xlsx", "jpg", "jpeg", "png"
]);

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
  const response = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      "content-type": "application/json",
      ...(init.headers || {})
    }
  });
  if (!response.ok) throw new Error(`Database request failed (${response.status}): ${await response.text()}`);
  return response.status === 204 ? null : response.json();
}

function createMcpServer(env: Env) {
  const server = new McpServer({ name: env.APP_NAME || "ContextForge MCP", version: "0.1.0" });

  server.tool(
    "search_knowledge",
    "Search indexed study materials using full-text relevance. Returns passages with document, page/slide, and source metadata.",
    {
      query: z.string().min(2).max(1000),
      limit: z.number().int().min(1).max(20).optional()
    },
    async ({ query, limit }) => {
      const rows = await supabase(env, "rpc/search_knowledge_chunks", {
        method: "POST",
        body: JSON.stringify({ search_query: query, result_limit: limit ?? 8 })
      }) as Array<Record<string, unknown>>;
      return {
        content: [{ type: "text", text: JSON.stringify({ query, results: rows }, null, 2) }]
      };
    }
  );

  server.tool(
    "list_knowledge_documents",
    "List study documents and their indexing status. Use this to discover available books, lecture notes, presentations, and references.",
    {
      collection: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional()
    },
    async ({ collection, limit }) => {
      const params = new URLSearchParams({
        select: "id,title,file_name,mime_type,file_size_bytes,status,collection,created_at",
        order: "created_at.desc",
        limit: String(limit ?? 30)
      });
      if (collection) params.set("collection", `eq.${collection}`);
      const rows = await supabase(env, `documents?${params.toString()}`);
      return { content: [{ type: "text", text: JSON.stringify(rows, null, 2) }] };
    }
  );

  server.tool(
    "get_document",
    "Get metadata and storage information for one study document by its UUID.",
    { document_id: z.string().uuid() },
    async ({ document_id }) => {
      const rows = await supabase(env, `documents?id=eq.${document_id}&select=id,title,file_name,mime_type,file_size_bytes,status,collection,description,created_at`);
      return { content: [{ type: "text", text: JSON.stringify(rows, null, 2) }] };
    }
  );

  server.tool(
    "get_study_context",
    "Retrieve a compact, source-grounded context pack for a topic. Includes matching passages and source locations.",
    {
      topic: z.string().min(2).max(1000),
      limit: z.number().int().min(1).max(15).optional()
    },
    async ({ topic, limit }) => {
      const rows = await supabase(env, "rpc/search_knowledge_chunks", {
        method: "POST",
        body: JSON.stringify({ search_query: topic, result_limit: limit ?? 10 })
      }) as Array<Record<string, unknown>>;
      const context = rows.map((row, i) => ({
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
            instruction: "Base claims on the supplied passages. Cite the document and page/slide where available. Explicitly identify gaps rather than inventing missing details.",
            sources: context
          }, null, 2)
        }]
      };
    }
  );

  server.tool(
    "list_collections",
    "List available study-material collections and their document counts.",
    {},
    async () => {
      const rows = await supabase(env, "collections?select=id,name,description,created_at&order=name.asc");
      return { content: [{ type: "text", text: JSON.stringify(rows, null, 2) }] };
    }
  );

  return server;
}

async function handleMcp(request: Request, env: Env): Promise<Response> {
  const server = createMcpServer(env);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}

async function handleUpload(request: Request, env: Env): Promise<Response> {
  if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401);
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File)) return json({ error: "Expected multipart field named 'file'." }, 400);

  const maxBytes = Number(env.MAX_UPLOAD_MB || 25) * 1024 * 1024;
  if (file.size < 1 || file.size > maxBytes) return json({ error: `File must be between 1 byte and ${maxBytes} bytes.` }, 413);
  const extension = file.name.split(".").pop()?.toLowerCase() || "";
  if (!allowedExtensions.has(extension)) return json({ error: "Unsupported file extension." }, 415);

  const id = crypto.randomUUID();
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 180);
  const key = `uploads/${id}/${safeName}`;
  await env.MATERIALS.put(key, file.stream(), {
    httpMetadata: { contentType: file.type || "application/octet-stream" },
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
        mime_type: file.type || "application/octet-stream",
        file_size_bytes: file.size,
        status: "uploaded",
        collection: String(form.get("collection") || "Unsorted").slice(0, 100)
      })
    });
    return json({ document: Array.isArray(inserted) ? inserted[0] : inserted, message: "Original file stored. Text extraction and indexing are pending." }, 201);
  } catch (error) {
    await env.MATERIALS.delete(key);
    return json({ error: error instanceof Error ? error.message : "Could not save document metadata." }, 500);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ status: "ok", service: "ContextForge MCP", version: "0.1.0" });
    }
    if (url.pathname === "/api/upload" && request.method === "POST") {
      return handleUpload(request, env);
    }
    if (url.pathname === "/mcp") {
      if (request.method !== "POST" && request.method !== "GET" && request.method !== "DELETE") {
        return json({ error: "Method not allowed" }, 405);
      }
      return handleMcp(request, env);
    }
    return json({ error: "Not found" }, 404);
  }
};
