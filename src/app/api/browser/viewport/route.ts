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
import { browserSetViewport } from "@/lib/browser";
import { resolveRequestBrowserKey } from "@/app/api/browser/_lib";
import { z } from "zod";

export const dynamic = "force-dynamic";

const VIEWPORT_RATE = { capacity: 60, refillPerSec: 12 };

const viewportSchema = z.object({
  width: z.number().int().min(240).max(1920),
  height: z.number().int().min(200).max(1440),
  deviceScaleFactor: z.number().min(1).max(3).optional(),
});

export const POST = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `browser-viewport:${user.id}`, VIEWPORT_RATE);
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (!body) return apiError("Invalid JSON body.", 400);
  const parsed = viewportSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid viewport dimensions.", 400, { details: parsed.error.flatten() });
  }

  const sessionKey = resolveRequestBrowserKey(req, user.id, body);
  const r = await browserSetViewport(parsed.data, sessionKey);
  if (!r.ok) {
    return apiError(r.error || "Failed to update browser viewport.", 422);
  }
  return ok({ ok: true });
});
