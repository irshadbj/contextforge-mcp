import { NextRequest, NextResponse } from "next/server";
import { hasSession, unauthorized } from "@/lib/auth";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  if (!(await hasSession())) return unauthorized();
  const base = process.env.NEXT_PUBLIC_INGESTION_URL || process.env.VERCEL_URL;
  const secret = process.env.INGESTION_SECRET;
  if (!base || !secret) return NextResponse.json({ error: "Ingestion service is not configured." }, { status: 503 });

  const body = await request.json().catch(() => ({}));
  if (typeof body.document_id !== "string" || !/^[0-9a-f-]{36}$/i.test(body.document_id)) {
    return NextResponse.json({ error: "A valid document_id UUID is required." }, { status: 400 });
  }

  const endpoint = base.startsWith("http")
    ? base.replace(/\/$/, "") + "/api/ingest"
    : "https://" + base.replace(/\/$/, "") + "/api/ingest";

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      authorization: "Bearer " + secret,
      "content-type": "application/json"
    },
    body: JSON.stringify({ document_id: body.document_id }),
    cache: "no-store"
  });
  const result = await response.text();
  return new NextResponse(result, {
    status: response.status,
    headers: { "content-type": response.headers.get("content-type") || "application/json" }
  });
}
