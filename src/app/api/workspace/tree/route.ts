import { createHash } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { getActiveWorkspace, ensureDefaultWorkspace, readTree } from "@/lib/workspace";
import { withErrorHandler, unauthorized } from "@/app/api/_lib/helpers";
import { matchesIfNoneMatch } from "@/app/api/_lib/http-cache";

export const dynamic = "force-dynamic";

export const GET = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `ws-files:${user.id}`, RATE_LIMITS.terminal);
  if (limited) return limited;

  let ws = await getActiveWorkspace(user.id);
  if (!ws) ws = await ensureDefaultWorkspace(user.id);
  const tree = await readTree(user.id, ws.name, 6, ws.rootDir);

  const payload = JSON.stringify({ workspace: { id: ws.id, name: ws.name }, tree });
  const etag = `"tree-${createHash("sha1").update(payload).digest("base64url").slice(0, 16)}"`;
  const cacheHeaders = {
    ETag: etag,
    "Cache-Control": "private, no-cache",
  };

  if (matchesIfNoneMatch(req.headers.get("if-none-match"), etag)) {
    return new NextResponse(null, { status: 304, headers: cacheHeaders });
  }

  return new NextResponse(payload, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...cacheHeaders,
    },
  });
});
