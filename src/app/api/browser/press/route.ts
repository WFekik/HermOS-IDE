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
import { browserPress } from "@/lib/browser";
import { resolveRequestBrowserKey, rejectIfAgentControlsBrowser, BROWSER_RATE } from "@/app/api/browser/_lib";
import { z } from "zod";

export const dynamic = "force-dynamic";

// See open/route.ts — sized to cover live polling without 429 starvation.
const pressSchema = z.object({
  key: z
    .string()
    .min(1)
    .max(80)
    .refine((v) => v === " " || v.trim().length > 0, { message: "Key must not be empty." }),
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
  const parsed = pressSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid press payload.", 400, { details: parsed.error.flatten() });
  }

  const sessionKey = resolveRequestBrowserKey(req, user.id, body);
  const locked = rejectIfAgentControlsBrowser(sessionKey);
  if (locked) return locked;
  const r = await browserPress(parsed.data.key, sessionKey);
  if (!r.ok) return apiError(r.error || "Key press failed.", 422);
  return ok({ ok: true, snapshot: r.snapshot });
});
