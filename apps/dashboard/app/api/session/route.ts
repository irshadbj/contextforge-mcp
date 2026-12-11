import { NextRequest, NextResponse } from "next/server";
import { createSession, destroySession, hasSession } from "@/lib/auth";

export const runtime = "nodejs";

export async function GET() {
  return NextResponse.json({ authenticated: await hasSession() });
}

export async function POST(request: NextRequest) {
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || !("password" in body) || typeof body.password !== "string" || !(await createSession(body.password))) {
    return NextResponse.json({ error: "Incorrect password or dashboard password is not configured." }, { status: 401 });
  }
  return NextResponse.json({ authenticated: true });
}

export async function DELETE() {
  await destroySession();
  return NextResponse.json({ authenticated: false });
}
