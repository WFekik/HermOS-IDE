import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

/**
 * Nonce-based Content-Security-Policy for document requests.
 *
 * Runs before rendering (proxy convention): mints a per-request nonce that
 * Next.js applies automatically to framework inline scripts/bootstrap.
 * `script-src` therefore needs no `'unsafe-inline'` — only scripts carrying
 * the nonce (or loaded by a nonce-trusted script via 'strict-dynamic') run.
 * The root layout is already force-dynamic, so nonces are always available
 * at render time. API/static routes are excluded by the matcher (they are
 * not documents; `/api/browser/proxy` sets its own authoritative CSP).
 *
 * This replaces the static `headers()` CSP in next.config.ts, which had to
 * allow `'unsafe-inline'` for every response.
 */
export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const isProd = process.env.NODE_ENV === "production";
  const csp = [
    "default-src 'self'",
    "frame-ancestors 'self'",
    "frame-src 'self' http://localhost:* http://127.0.0.1:* http://[::1]:*",
    "base-uri 'self'",
    "form-action 'self'",
    isProd ? "img-src 'self' data: blob:" : "img-src 'self' data: blob: https:",
    isProd
      ? "connect-src 'self' ws: wss:"
      : "connect-src 'self' ws://localhost:* ws://127.0.0.1:* ws://[::1]:* http://localhost:* http://127.0.0.1:* http://[::1]:*",
    "font-src 'self' data:",
    // Inline style attributes (SSR panels, framer-motion) still require
    // 'unsafe-inline' for styles; script-src is the locked-down directive.
    "style-src 'self' 'unsafe-inline'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isProd ? " 'wasm-unsafe-eval'" : " 'unsafe-eval'"}`,
    "object-src 'none'",
    "worker-src 'self' blob:",
  ].join("; ");

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);

  // HSTS is only meaningful over HTTPS; browsers ignore it on loopback HTTP.
  // X-Forwarded-Proto is client-spoofable, so honor it only behind a trusted
  // proxy (same TRUST_PROXY gate as the API helpers).
  const proto =
    process.env.TRUST_PROXY === "true"
      ? (request.headers.get("x-forwarded-proto") ?? request.nextUrl.protocol)
      : request.nextUrl.protocol;
  if (proto.startsWith("https")) {
    response.headers.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
  }

  return response;
}

export const config = {
  matcher: [
    {
      source: "/((?!api|_next/static|_next/image|favicon.ico).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
