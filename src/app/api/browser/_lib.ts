import type { NextRequest } from "next/server";
import { resolveScopedBrowserKey } from "@/lib/browser";

/** Shared browser-route rate limit (stop uses a tighter one). */
export const BROWSER_RATE = { capacity: 40, refillPerSec: 8 };
export const BROWSER_STOP_RATE = { capacity: 20, refillPerSec: 4 };

/**
 * Resolve an isolated per-user browser session key from an optional `sessionKey`
 * request body field or `?sessionKey=` query parameter. Defaults to `userId`.
 */
export function resolveRequestBrowserKey(
  req: NextRequest,
  userId: string,
  body?: unknown,
): string {
  let bodyScope: string | null = null;
  if (
    body &&
    typeof body === "object" &&
    "sessionKey" in body &&
    typeof (body as { sessionKey?: unknown }).sessionKey === "string"
  ) {
    bodyScope = (body as { sessionKey: string }).sessionKey;
  }
  const queryScope = req.nextUrl?.searchParams?.get("sessionKey") ?? new URL(req.url).searchParams.get("sessionKey");
  return resolveScopedBrowserKey(userId, bodyScope ?? queryScope);
}
