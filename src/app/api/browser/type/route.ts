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
import { browserType } from "@/lib/browser";
import { resolveRequestBrowserKey, rejectIfAgentControlsBrowser, BROWSER_RATE } from "@/app/api/browser/_lib";
import { z } from "zod";

export const dynamic = "force-dynamic";

// See open/route.ts — sized to cover live polling without 429 starvation.
const typeSchema = z
  .object({
    ref: z.string().trim().min(1).max(500).optional(),
    selector: z.string().trim().min(1).max(500).optional(),
    text: z.string().max(2000),
    append: z.boolean().optional(),
    submit: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.ref || v.selector), {
    message: "Provide ref or selector.",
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
  const parsed = typeSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid type payload.", 400, { details: parsed.error.flatten() });
  }

  const target = parsed.data.ref ?? parsed.data.selector ?? "";
  const sessionKey = resolveRequestBrowserKey(req, user.id, body);
  const locked = rejectIfAgentControlsBrowser(sessionKey);
  if (locked) return locked;
  const r = await browserType(target, parsed.data.text, sessionKey, {
    append: parsed.data.append,
    submit: parsed.data.submit,
  });
  if (!r.ok) {
    return apiError(
      r.error || "Browser input failed.",
      422,
      "snapshot" in r && r.snapshot ? { snapshot: r.snapshot } : undefined,
    );
  }
  return ok({ ok: true, snapshot: r.snapshot });
});
