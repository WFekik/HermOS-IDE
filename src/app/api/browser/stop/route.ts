import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit, getClientIp } from "@/lib/rate-limit";
import {
  apiError,
  audit,
  ok,
  parseJson,
  unauthorized,
  withErrorHandler,
} from "@/app/api/_lib/helpers";
import { BROWSER_STOP_RATE } from "@/app/api/browser/_lib";
import { stopBrowserControl } from "@/lib/browser";
import { getSubagent } from "@/lib/ai/subagents";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

async function resolveActivityScope(
  req: NextRequest,
  userId: string,
  body: unknown,
): Promise<string | null> {
  let raw: string | null = null;
  if (
    body &&
    typeof body === "object" &&
    typeof (body as { sessionKey?: unknown }).sessionKey === "string"
  ) {
    raw = (body as { sessionKey: string }).sessionKey.trim();
  }
  if (!raw) {
    raw = req.nextUrl?.searchParams?.get("sessionKey")?.trim() || null;
  }
  if (!raw) return null;

  if (raw.startsWith("conv:")) {
    const conversationId = raw.slice("conv:".length);
    if (!conversationId) return null;
    const conversation = await db.conversation.findFirst({
      where: { id: conversationId, userId },
      select: { id: true },
    });
    return conversation ? raw : null;
  }
  if (raw.startsWith("sa:")) {
    const subagentId = raw.slice("sa:".length);
    if (!subagentId) return null;
    return getSubagent(userId, subagentId) ? raw : null;
  }
  return null;
}

export const POST = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `browser:${user.id}`, BROWSER_STOP_RATE);
  if (limited) return limited;

  const body = await parseJson<unknown>(req).catch(() => null);
  const scope = await resolveActivityScope(req, user.id, body);
  if (!scope) return apiError("Invalid browser activity scope.", 400);

  stopBrowserControl(scope);
  await audit(user.id, "browser_stop", scope, getClientIp(req));
  return ok({ ok: true });
});
