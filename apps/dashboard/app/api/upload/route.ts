import { NextRequest, NextResponse } from "next/server";
import { hasSession, unauthorized } from "@/lib/auth";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  if (!(await hasSession())) return unauthorized();
  const worker = process.env.WORKER_API_URL;
  const key = process.env.WORKER_ADMIN_API_KEY;
  if (!worker || !key) return NextResponse.json({ error: "Worker upload is not configured." }, { status: 503 });

  const incoming = await request.formData();
  const file = incoming.get("file");
  if (!(file instanceof File)) return NextResponse.json({ error: "Choose a file to upload." }, { status: 400 });

  const outgoing = new FormData();
  outgoing.set("file", file, file.name);
  outgoing.set("collection", String(incoming.get("collection") || "Unsorted"));

  const response = await fetch(worker.replace(/\/$/, "") + "/api/upload", {
    method: "POST",
    headers: { authorization: "Bearer " + key },
    body: outgoing,
    cache: "no-store"
  });
  const body = await response.text();
  return new NextResponse(body, {
    status: response.status,
    headers: { "content-type": response.headers.get("content-type") || "application/json" }
  });
}
