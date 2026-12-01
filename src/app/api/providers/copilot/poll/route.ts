import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit, getClientIp } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import { encrypt } from "@/lib/encryption";
import { parseModelsColumn } from "@/lib/provider-models";
import {
  apiError,
  audit,
  ok,
  parseJson,
  toProviderKeyDTO,
  withErrorHandler,
} from "@/app/api/_lib/helpers";
import {
  CopilotAuthError,
  exchangeCopilotToken,
  normalizeEnterpriseDomain,
  pollCopilotDeviceFlow,
  serializeCopilotSecret,
} from "@/lib/ai/copilot-auth";

export const dynamic = "force-dynamic";

const pollRequestSchema = z.object({
  deviceCode: z.string().trim().min(1).max(256),
  enterpriseDomain: z.string().trim().max(253).optional(),
});

/** POST /api/providers/copilot/poll — polls GitHub Device Flow and persists encrypted Copilot OAuth token. */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();
  const limited = await withRateLimit(req, `copilot-poll:${user.id}`, {
    capacity: 30,
    refillPerSec: 30 / 60,
  });
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (!body) return apiError("Invalid JSON body.", 400);
  const parsed = pollRequestSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid Copilot poll request.", 400, {
      details: parsed.error.flatten(),
    });
  }

  try {
    const enterpriseDomain = normalizeEnterpriseDomain(parsed.data.enterpriseDomain);
    const poll = await pollCopilotDeviceFlow({
      deviceCode: parsed.data.deviceCode,
      enterpriseDomain,
    });

    if (poll.status !== "authorized") {
      return ok(poll);
    }

    // Verify entitlement and discover dynamic inference endpoint before persisting.
    const session = await exchangeCopilotToken(poll.oauthToken, enterpriseDomain, {
      forceRefresh: true,
    });

    const encryptedKey = encrypt(serializeCopilotSecret(poll.oauthToken, enterpriseDomain));
    const keyHint = poll.oauthToken.length >= 8 ? poll.oauthToken.slice(-4) : "****";
    const storedBaseUrl = enterpriseDomain ? `https://${enterpriseDomain}` : null;

    const row = await db.providerKey.upsert({
      where: { userId_provider: { userId: user.id, provider: "github-copilot" } },
      create: {
        userId: user.id,
        provider: "github-copilot",
        encryptedKey,
        keyHint,
        baseUrl: storedBaseUrl,
        models: null,
        isActive: true,
      },
      update: {
        encryptedKey,
        keyHint,
        baseUrl: storedBaseUrl,
        isActive: true,
      },
    });

    await audit(
      user.id,
      "provider_key_save",
      `provider=github-copilot via=device_flow${enterpriseDomain ? ` domain=${enterpriseDomain}` : ""}`,
      getClientIp(req),
    );

    const baseDto = toProviderKeyDTO(row);
    const cfg = parseModelsColumn(row.models);
    return ok({
      status: "authorized",
      apiBaseUrl: session.apiBaseUrl,
      key: {
        ...baseDto,
        models: cfg.length ? cfg.map((m) => m.id) : baseDto.models,
        modelsConfig: cfg.length ? cfg : undefined,
      },
    });
  } catch (err) {
    if (err instanceof CopilotAuthError) {
      return apiError(err.message, err.status, { code: err.code });
    }
    throw err;
  }
});
