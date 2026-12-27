import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { apiError, ok, parseJson, withErrorHandler } from "@/app/api/_lib/helpers";
import { pollOpenRouterAuthFlow } from "@/lib/ai/openrouter-auth";

export const dynamic = "force-dynamic";

const pollSchema = z.object({
  state: z.string().trim().min(16).max(128),
});

/** POST /api/providers/openrouter/poll — checks completion of a user-bound PKCE flow. */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();
  const limited = await withRateLimit(req, `openrouter-poll:${user.id}`, {
    capacity: 30,
    refillPerSec: 30 / 60,
  });
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (!body) return apiError("Invalid JSON body.", 400);
  const parsed = pollSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid OpenRouter poll request.", 400, {
      details: parsed.error.flatten(),
    });
  }

  return ok(pollOpenRouterAuthFlow(user.id, parsed.data.state));
});
