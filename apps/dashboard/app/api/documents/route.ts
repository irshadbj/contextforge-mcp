import { NextResponse } from "next/server";
import { hasSession, unauthorized } from "@/lib/auth";

export const runtime = "nodejs";

export async function GET() {
  if (!(await hasSession())) return unauthorized();
  const base = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) return NextResponse.json({ error: "Database is not configured." }, { status: 503 });

  const url = new URL(base.replace(/\/$/, "") + "/rest/v1/documents");
  url.searchParams.set("select", "id,title,file_name,file_size_bytes,status,collection,error_message,created_at");
  url.searchParams.set("order", "created_at.desc");
  url.searchParams.set("limit", "100");

  const response = await fetch(url, {
    headers: { apikey: key, authorization: "Bearer " + key },
    cache: "no-store"
  });
  const body = await response.text();
  return new NextResponse(body, {
    status: response.status,
    headers: { "content-type": response.headers.get("content-type") || "application/json" }
  });
}
