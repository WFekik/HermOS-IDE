import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit, getClientIp } from "@/lib/rate-limit";
import { parseJson, withErrorHandler, ok, unauthorized, audit } from "@/app/api/_lib/helpers";
import { browserClose } from "@/lib/browser";
import { resolveRequestBrowserKey, rejectIfAgentControlsBrowser, BROWSER_RATE } from "@/app/api/browser/_lib";

export const dynamic = "force-dynamic";

// See open/route.ts — sized to cover live polling without 429 starvation.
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
  const locked = rejectIfAgentControlsBrowser(sessionKey);
  if (locked) return locked;
  await browserClose(sessionKey);
  await audit(user.id, "browser_close", undefined, getClientIp(req));
  return ok({ ok: true });
});
