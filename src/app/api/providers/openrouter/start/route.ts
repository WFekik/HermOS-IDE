import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { apiError, ok, parseJson, withErrorHandler } from "@/app/api/_lib/helpers";
import {
  createOpenRouterAuthFlow,
  normalizeCallbackOrigin,
  OpenRouterAuthError,
} from "@/lib/ai/openrouter-auth";

export const dynamic = "force-dynamic";

const startSchema = z
  .object({
    callbackOrigin: z.string().trim().min(1).max(256).optional(),
  })
  .optional();

/** POST /api/providers/openrouter/start — initiates OpenRouter OAuth PKCE flow. */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();
  const limited = await withRateLimit(req, `openrouter-start:${user.id}`, {
    capacity: 10,
    refillPerSec: 10 / 60,
  });
  if (limited) return limited;

  const parsedBody = (await parseJson(req)) ?? undefined;
  const parsed = startSchema.safeParse(parsedBody);
  if (!parsed.success) {
    return apiError("Invalid OpenRouter auth request.", 400, {
      details: parsed.error.flatten(),
    });
  }

  const serverOrigin = req.nextUrl.origin;
  try {
    if (parsed.data?.callbackOrigin) {
      const requestedOrigin = normalizeCallbackOrigin(parsed.data.callbackOrigin);
      if (requestedOrigin !== serverOrigin) {
        return apiError("Callback origin must match the current HermOS origin.", 400, {
          code: "CALLBACK_ORIGIN_MISMATCH",
        });
      }
    }
    const flow = createOpenRouterAuthFlow(user.id, serverOrigin);
    return ok(flow);
  } catch (err) {
    if (err instanceof OpenRouterAuthError) {
      return apiError(err.message, err.status, { code: err.code });
    }
    throw err;
  }
});
