import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { apiError, ok, withErrorHandler } from "@/app/api/_lib/helpers";
import { CopilotAuthError, startCopilotDeviceFlow } from "@/lib/ai/copilot-auth";

export const dynamic = "force-dynamic";

const deviceRequestSchema = z
  .object({
    enterpriseDomain: z.string().trim().max(253).optional(),
  })
  .optional();

/** POST /api/providers/copilot/device — initiates GitHub OAuth Device Flow for Copilot. */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();
  const limited = await withRateLimit(req, `copilot-device:${user.id}`, {
    capacity: 10,
    refillPerSec: 10 / 60,
  });
  if (limited) return limited;

  const rawBody = await req.text();
  let parsedBody: unknown = undefined;
  if (rawBody.trim()) {
    try {
      parsedBody = JSON.parse(rawBody);
    } catch {
      return apiError("Invalid JSON body.", 400);
    }
  }

  const parsed = deviceRequestSchema.safeParse(parsedBody);
  if (!parsed.success) {
    return apiError("Invalid Copilot device request.", 400, {
      details: parsed.error.flatten(),
    });
  }

  try {
    const result = await startCopilotDeviceFlow({
      enterpriseDomain: parsed.data?.enterpriseDomain || undefined,
    });
    return ok(result);
  } catch (err) {
    if (err instanceof CopilotAuthError) {
      return apiError(err.message, err.status, { code: err.code });
    }
    throw err;
  }
});
