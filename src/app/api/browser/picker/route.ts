import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import {
  apiError,
  ok,
  parseJson,
  unauthorized,
  withErrorHandler,
} from "@/app/api/_lib/helpers";
import {
  browserPollPicker,
  browserStartPicker,
  browserStopPicker,
} from "@/lib/browser";
import {
  BROWSER_RATE,
  rejectIfAgentControlsBrowser,
  resolveRequestBrowserKey,
} from "@/app/api/browser/_lib";

export const dynamic = "force-dynamic";

const pickerSchema = z.object({
  action: z.enum(["start", "poll", "stop"]),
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
  const parsed = pickerSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid picker payload.", 400, {
      details: parsed.error.flatten(),
    });
  }

  const sessionKey = resolveRequestBrowserKey(req, user.id, body);
  const { action } = parsed.data;

  if (action === "start") {
    const blocked = rejectIfAgentControlsBrowser(sessionKey);
    if (blocked) return blocked;
    const r = await browserStartPicker(sessionKey);
    if (!r.ok) return apiError(r.error, 422);
    return ok({ ok: true, active: r.active });
  }

  if (action === "stop") {
    const r = await browserStopPicker(sessionKey);
    if (!r.ok) return apiError(r.error, 422);
    return ok({ ok: true });
  }

  const r = await browserPollPicker(sessionKey);
  if (!r.ok) return apiError(r.error, 422);
  return ok({
    ok: true,
    active: r.active,
    hasSelection: r.hasSelection,
    cancelled: r.cancelled,
    submitted: r.submitted,
  });
});
