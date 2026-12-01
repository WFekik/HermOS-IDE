import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { withErrorHandler, ok, unauthorized } from "@/app/api/_lib/helpers";
import { getBrowserSession, listBrowserSessions } from "@/lib/browser";
import { resolveRequestBrowserKey } from "@/app/api/browser/_lib";

export const dynamic = "force-dynamic";

// See open/route.ts — sized to cover live polling without 429 starvation.
const BROWSER_RATE = { capacity: 40, refillPerSec: 8 };

export const GET = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `browser:${user.id}`, BROWSER_RATE);
  if (limited) return limited;

  const sessionKey = resolveRequestBrowserKey(req, user.id);
  const session = getBrowserSession(sessionKey);
  const sessions = listBrowserSessions(user.id);
  return ok({ session, sessions });
});
