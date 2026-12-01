import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { withErrorHandler, ok, unauthorized } from "@/app/api/_lib/helpers";
import { ensureBrowserRuntime, getBrowserRuntimeStatus } from "@/lib/browser";

export const dynamic = "force-dynamic";

const RUNTIME_RATE = { capacity: 20, refillPerSec: 2 };

export const GET = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `browser-runtime:${user.id}`, RUNTIME_RATE);
  if (limited) return limited;

  return ok({ status: getBrowserRuntimeStatus() });
});

export const POST = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `browser-runtime:${user.id}`, RUNTIME_RATE);
  if (limited) return limited;

  const result = await ensureBrowserRuntime();
  return ok({
    ok: result.ok,
    status: result.status,
    ...(result.error ? { error: result.error } : {}),
  });
});
