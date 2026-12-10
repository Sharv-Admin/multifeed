import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { oauthServerSecret } from "@/lib/oauth/env";
import { isTokenOperation, tokenRequest } from "@/lib/oauth/token-request";

/**
 * Lets the Convex backend renew a social login without holding the app keys.
 * Only callers with OAUTH_SERVER_SECRET get through. The platform's reply is
 * relayed as { status, body } with HTTP 200; any other status from this route
 * means the website itself failed.
 */
export async function POST(request: Request) {
  const expected = Buffer.from(`Bearer ${oauthServerSecret()}`);
  const provided = Buffer.from(request.headers.get("authorization") ?? "");
  if (
    provided.length !== expected.length ||
    !timingSafeEqual(provided, expected)
  ) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const payload = (await request.json().catch(() => null)) as {
    op?: unknown;
    token?: unknown;
  } | null;
  const op = payload?.op;
  const token = payload?.token;
  if (
    !isTokenOperation(op) ||
    typeof token !== "string" ||
    !token ||
    token.length > 8192
  ) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const { url, init } = tokenRequest(op, token);
  const res = await fetch(url, {
    ...init,
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.json().catch(() => ({}));
  return NextResponse.json({ status: res.status, body });
}
