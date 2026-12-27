import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { apiError, ok, withErrorHandler } from "@/app/api/_lib/helpers";
import { KiloAuthError, startKiloDeviceFlow } from "@/lib/ai/kilo-auth";

export const dynamic = "force-dynamic";

/** POST /api/providers/kilo/device — initiates Kilo Gateway device authorization flow. */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();
  const limited = await withRateLimit(req, `kilo-device:${user.id}`, {
    capacity: 10,
    refillPerSec: 10 / 60,
  });
  if (limited) return limited;

  try {
    const result = await startKiloDeviceFlow(user.id);
    return ok(result);
  } catch (err) {
    if (err instanceof KiloAuthError) {
      return apiError(err.message, err.status, { code: err.code });
    }
    throw err;
  }
});
