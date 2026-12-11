import { cookies } from "next/headers";
import { NextResponse } from "next/server";

const COOKIE_NAME = "contextforge_session";
const encoder = new TextEncoder();

async function signature(value: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signed = await crypto.subtle.sign("HMAC", key, encoder.encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(signed))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export async function createSession(password: string): Promise<boolean> {
  const expected = process.env.DASHBOARD_PASSWORD;
  if (!expected || password !== expected) return false;
  const expiry = String(Date.now() + 1000 * 60 * 60 * 24 * 7);
  const payload = expiry;
  const sig = await signature(payload, expected);
  const store = await cookies();
  store.set(COOKIE_NAME, payload + "." + sig, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: 60 * 60 * 24 * 7
  });
  return true;
}

export async function hasSession(): Promise<boolean> {
  const secret = process.env.DASHBOARD_PASSWORD;
  if (!secret) return false;
  const store = await cookies();
  const value = store.get(COOKIE_NAME)?.value;
  if (!value) return false;
  const [expiry, supplied] = value.split(".");
  if (!expiry || !supplied || !/^\d+$/.test(expiry) || Number(expiry) < Date.now()) return false;
  const expected = await signature(expiry, secret);
  return supplied === expected;
}

export async function destroySession() {
  const store = await cookies();
  store.delete(COOKIE_NAME);
}

export function unauthorized() {
  return NextResponse.json({ error: "Authentication required." }, { status: 401 });
}
