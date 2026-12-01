import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { withErrorHandler, apiError } from "@/app/api/_lib/helpers";
import { checkUrlHost, getSsrfDispatcher } from "@/lib/ssrf";
import { PROXY_CSP } from "@/lib/csp";
import { rewriteHtmlUrls, injectBaseTag } from "@/lib/browser-proxy";

export const dynamic = "force-dynamic";

/**
 * Redirect cap for the browser preview proxy. Midway between
 * PROVIDER_MAX_REDIRECTS (3, ssrf-fetch.ts) and AGENT_WEB_MAX_REDIRECTS (10,
 * tools.ts): preview pages redirect (consent, locale) but are rendered HTML,
 * not API calls. This loop already validates every hop via checkUrlHost, so
 * it is per-hop safe like fetchWithSsrf — kept separate because it streams
 * HTML rewriting with route-specific 502 mapping. Keep all three caps at
 * their single sources.
 */
const MAX_REDIRECTS = 5;
const PROXY_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MB size limit to prevent memory DoS

async function readResponseTextWithLimit(res: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
  const cl = res.headers.get("content-length");
  if (cl && Number(cl) > maxBytes) {
    try { await res.body?.cancel(); } catch {}
    throw new Error(`Response size exceeds limit of ${maxBytes / (1024 * 1024)}MB.`);
  }
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw new Error(`Response size exceeds limit of ${maxBytes / (1024 * 1024)}MB.`);
        }
        chunks.push(value);
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    return new TextDecoder().decode(merged);
  }
  const txt = await res.text();
  if (txt.length > maxBytes) {
    throw new Error(`Response size exceeds limit of ${maxBytes / (1024 * 1024)}MB.`);
  }
  return txt;
}

export const GET = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();
  const limited = await withRateLimit(req, `browser-proxy:${user.id}`, { capacity: 30, refillPerSec: 2 });
  if (limited) return limited;
  const { searchParams } = new URL(req.url);
  const targetUrl = searchParams.get("url");

  if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
    return apiError("Invalid or missing target URL.", 400);
  }

  // SSRF guard on the initial target AND every redirect hop — mirrors the
  // agent-side realHttpFetch policy (checkUrlHost from lib/ssrf.ts).
  const initialBlocked = await checkUrlHost(targetUrl);
  if (initialBlocked) {
    return apiError(`Target refused: ${initialBlocked}`, 403);
  }

  try {
    let current = targetUrl;
    let hops = 0;
    let res: Response;
    let body: string;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROXY_TIMEOUT_MS);
    try {
      for (;;) {
        const hopBlocked = await checkUrlHost(current);
        if (hopBlocked) {
          return apiError(`Redirect refused: ${hopBlocked}`, 403);
        }
        res = await fetch(current, {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            // No explicit Accept-Encoding: let undici negotiate gzip/br — the
            // wire transfer is compressed and res.text() transparently
            // decodes, so <base> injection below still sees plain HTML.
          },
          redirect: "manual",
          signal: controller.signal,
          dispatcher: getSsrfDispatcher(),
        } as RequestInit);

        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get("location");
          try {
            await res.body?.cancel();
          } catch {
            /* ignore */
          }
          if (!location) return apiError("Redirect without a Location header.", 502);
          if (++hops > MAX_REDIRECTS) return apiError("Too many redirects.", 502);
          try {
            current = new URL(location, current).toString();
          } catch {
            return apiError("Invalid redirect location.", 502);
          }
          continue;
        }
        break;
      }

      body = await readResponseTextWithLimit(res);
    } finally {
      clearTimeout(timer);
    }

    const contentType = res.headers.get("content-type") || "text/html; charset=utf-8";

    // If HTML, resolve relative subresources and inject base tag and referrer policy.
    // `<base>` is the primary mechanism; `rewriteHtmlUrls` is defense-in-depth
    // so pages keep working even if base is stripped downstream.
    if (contentType.toLowerCase().includes("text/html")) {
      body = rewriteHtmlUrls(body, current);
      body = injectBaseTag(body, current);
    }

    const headers = new Headers();
    headers.set("Content-Type", contentType);
    // Sandbox the proxied document: scripts/forms/popups still run so pages
    // render, but the document gets an opaque origin (no allow-same-origin),
    // so attacker-controlled HTML cannot read app cookies or call app APIs
    // same-origin. Permissive subresource CSP allows external CSS, fonts, and images.
    // Single source of truth — see src/lib/csp.ts (also used by next.config.ts).
    headers.set("Content-Security-Policy", PROXY_CSP);
    headers.set("X-Content-Type-Options", "nosniff");
    // Prevent the browser from caching stale proxied pages.
    headers.set("Cache-Control", "no-store");

    return new NextResponse(body, {
      status: res.status,
      headers,
    });
  } catch (err) {
    const reason =
      err instanceof Error && err.name === "AbortError"
        ? "Target timed out."
        : "Failed to proxy target URL.";
    return apiError(reason, 502);
  }
});