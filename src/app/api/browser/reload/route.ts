import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { parseJson, withErrorHandler, ok, apiError, unauthorized } from "@/app/api/_lib/helpers";
import { browserReload } from "@/lib/browser";
import { resolveRequestBrowserKey } from "@/app/api/browser/_lib";

export const dynamic = "force-dynamic";

const BROWSER_RATE = { capacity: 40, refillPerSec: 8 };

export const POST = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `browser:${user.id}`, BROWSER_RATE);
  if (limited) return limited;

  const body = await parseJson<unknown>(req).catch(() => null);
  const sessionKey = resolveRequestBrowserKey(req, user.id, body);
  const r = await browserReload(sessionKey);
  if (!r.ok) return apiError(r.error || "Failed to reload page.", 422);
  return ok({ ok: true, snapshot: r.snapshot, session: r.session });
});
