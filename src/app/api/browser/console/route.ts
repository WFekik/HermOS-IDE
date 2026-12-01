import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { withErrorHandler, ok, apiError, unauthorized } from "@/app/api/_lib/helpers";
import { browserConsole, browserErrors } from "@/lib/browser";
import { resolveRequestBrowserKey } from "@/app/api/browser/_lib";

export const dynamic = "force-dynamic";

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

  const clear = new URL(req.url).searchParams.get("clear") === "true";
  const sessionKey = resolveRequestBrowserKey(req, user.id);
  const [con, errs] = await Promise.all([
    browserConsole({ clear }, sessionKey),
    browserErrors({ clear }, sessionKey),
  ]);
  if (!con.ok && !errs.ok) {
    return apiError(con.error || errs.error || "Failed to read browser console.", 422);
  }
  return ok({
    ok: true,
    console: con.ok ? con.output : "",
    errors: errs.ok ? errs.output : "",
  });
});
