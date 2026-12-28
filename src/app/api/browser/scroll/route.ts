import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import {
  withErrorHandler,
  parseJson,
  ok,
  apiError,
  unauthorized,
} from "@/app/api/_lib/helpers";
import { browserScroll } from "@/lib/browser";
import { resolveRequestBrowserKey, rejectIfAgentControlsBrowser, BROWSER_RATE } from "@/app/api/browser/_lib";
import { z } from "zod";

export const dynamic = "force-dynamic";

// See open/route.ts — sized to cover live polling without 429 starvation.
const scrollSchema = z.object({
  direction: z.enum(["up", "down", "left", "right"]).default("down"),
  px: z.number().int().min(1).max(10000).optional(),
  selector: z.string().trim().min(1).max(500).optional(),
  toElement: z.string().trim().min(1).max(500).optional(),
});

export const POST = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `browser:${user.id}`, BROWSER_RATE);
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (!body) return apiError("Invalid JSON body.", 400);
  const parsed = scrollSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid scroll payload.", 400, { details: parsed.error.flatten() });
  }

  const sessionKey = resolveRequestBrowserKey(req, user.id, body);
  const locked = rejectIfAgentControlsBrowser(sessionKey);
  if (locked) return locked;
  const r = await browserScroll(parsed.data.direction, parsed.data.px, sessionKey, {
    selector: parsed.data.selector,
    toElement: parsed.data.toElement,
  });
  if (!r.ok) return apiError(r.error || "Browser scroll failed.", 422);
  return ok({ ok: true, snapshot: r.snapshot, scroll: r.scroll });
});
