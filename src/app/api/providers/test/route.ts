import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { testProvider } from "@/lib/ai/executor";
import { PROVIDERS, getProvider } from "@/lib/ai/providers";
import { ProviderAuthError, resolveProviderAuth } from "@/lib/ai/provider-auth";
import { parseJson, withErrorHandler, apiError, unauthorized, ok } from "@/app/api/_lib/helpers";
import { providerIdSchema } from "@/lib/validation";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * POST /api/providers/test
 * body: { provider: ProviderId }
 * Tests the user's saved API key for the given provider by making a minimal
 * API call. Returns { ok, latencyMs?, error? }.
 */
export const POST = withErrorHandler(async (req: NextRequest): Promise<NextResponse> => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `provider-test:${user.id}`, { capacity: 30, refillPerSec: 30 / 60 });
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (!body) return apiError("Invalid JSON body.", 400);

  const providerParsed = providerIdSchema.safeParse(
    typeof body === "object" && body !== null && "provider" in body ? (body as { provider: unknown }).provider : undefined,
  );
  if (!providerParsed.success) {
    return apiError("Invalid provider.", 400, { details: providerParsed.error.flatten() });
  }
  const provider = providerParsed.data;
  const info = getProvider(provider) ?? PROVIDERS[provider];

  let auth;
  try {
    auth = await resolveProviderAuth(user.id, provider, { throwOnError: true });
  } catch (err) {
    if (err instanceof ProviderAuthError) {
      return ok({ ok: false, error: err.message });
    }
    throw err;
  }
  if (!auth) {
    return ok({ ok: false, error: "No API key saved for this provider." });
  }

  // Pick the first enabled model from the saved key's model list for testing.
  let testModel: string | undefined;
  if (auth.modelsJson) {
    try {
      const parsed = JSON.parse(auth.modelsJson);
      if (Array.isArray(parsed)) {
        testModel = parsed.find((m: any) => m.id && m.id !== "auto" && m.enabled !== false)?.id;
      }
    } catch { /* ignore */ }
  }
  if (!testModel && info?.models?.length) {
    testModel = info.models[0]?.id;
  }

  let result = await testProvider(provider, auth.apiKey, auth.baseUrl, testModel, { preResolved: true });
  if (
    !result.ok &&
    auth.refreshAuth &&
    result.error &&
    /\b401\b|rejected|unauthorized|expired/i.test(result.error)
  ) {
    const refreshed = await auth.refreshAuth().catch(() => null);
    if (refreshed) {
      result = await testProvider(provider, refreshed.apiKey, refreshed.baseUrl, testModel, { preResolved: true });
    }
  }
  return ok(result);
});
