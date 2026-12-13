import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit, getClientIp } from "@/lib/rate-limit";
import {
  withErrorHandler,
  parseJson,
  ok,
  apiError,
  unauthorized,
  audit,
} from "@/app/api/_lib/helpers";
import {
  bindNativeSession,
  getNativeBindingPort,
  getNativeBindingTargetId,
  getNativeCdpPort,
  isNativeAttached,
  listNativeCdpTargets,
  syncNativeSessionUrl,
  unbindNativeSession,
} from "@/lib/browser";
import { resolveRequestBrowserKey } from "@/app/api/browser/_lib";

export const dynamic = "force-dynamic";

// Same budget as the other browser routes: covers panel polling without
// starving live interactions.
const BROWSER_RATE = { capacity: 40, refillPerSec: 8 };

const nativeActionSchema = z.object({
  action: z.enum(["capabilities", "targets", "bind", "unbind", "url"]),
  targetId: z.string().trim().min(1).max(64).optional(),
  url: z.string().trim().min(1).max(2000).optional(),
  cdpPort: z.number().int().min(1).max(65535).optional(),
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
  const parsed = nativeActionSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid native browser payload.", 400, {
      details: parsed.error.flatten(),
    });
  }

  const sessionKey = resolveRequestBrowserKey(req, user.id, body);
  const { action } = parsed.data;

  if (action === "capabilities") {
    return ok({
      cdpPort: getNativeBindingPort(sessionKey) ?? getNativeCdpPort(),
      attached: isNativeAttached(sessionKey),
      targetId: getNativeBindingTargetId(sessionKey),
    });
  }
  if (action === "targets") {
    return ok({ targets: await listNativeCdpTargets(parsed.data.cdpPort ?? null) });
  }
  if (action === "bind") {
    if (!parsed.data.targetId) return apiError("targetId is required.", 400);
    const r = await bindNativeSession(sessionKey, parsed.data.targetId, parsed.data.cdpPort);
    if (!r.ok) return apiError(r.error || "Failed to bind native browser.", 422);
    await audit(
      user.id,
      "browser_native_bind",
      JSON.stringify({ targetId: parsed.data.targetId }),
      getClientIp(req),
    );
    return ok({ attached: true });
  }
  if (action === "unbind") {
    const r = await unbindNativeSession(sessionKey);
    if (!r.ok) return apiError(r.error || "Failed to unbind native browser.", 422);
    return ok({ attached: false });
  }
  // action === "url"
  if (!parsed.data.url) return apiError("url is required.", 400);
  const r = await syncNativeSessionUrl(sessionKey, parsed.data.url);
  if (!r.ok) return apiError(r.error || "Failed to sync native URL.", 422);
  return ok({ attached: isNativeAttached(sessionKey) });
});
