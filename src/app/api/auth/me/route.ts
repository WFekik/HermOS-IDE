import { withRateLimit } from "@/lib/rate-limit";
import { getCurrentUser } from "@/lib/session";
import { withErrorHandler, ok } from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";

export const GET = withErrorHandler(async (req: Request) => {
  const limited = await withRateLimit(req, "auth-me", { capacity: 60, refillPerSec: 1 });
  if (limited) return limited;
  const user = await getCurrentUser(req);
  return ok({ user });
});
