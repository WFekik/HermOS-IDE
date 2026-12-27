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
import { KiloAuthError, pollKiloDeviceFlow } from "@/lib/ai/kilo-auth";

export const dynamic = "force-dynamic";

const pollRequestSchema = z.object({
  flowId: z.string().trim().min(16).max(128).regex(/^[A-Za-z0-9_-]+$/),
});

/** POST /api/providers/kilo/poll — polls Kilo device auth and persists encrypted token. */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();
  const limited = await withRateLimit(req, `kilo-poll:${user.id}`, {
    capacity: 30,
    refillPerSec: 30 / 60,
  });
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (!body) return apiError("Invalid JSON body.", 400);
  const parsed = pollRequestSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid Kilo poll request.", 400, {
      details: parsed.error.flatten(),
    });
  }

  try {
    const poll = await pollKiloDeviceFlow(user.id, parsed.data.flowId);
    if (poll.status !== "authorized") {
      return ok(poll);
    }

    const encryptedKey = encrypt(poll.token);
    const keyHint = poll.token.length >= 8 ? poll.token.slice(-4) : "****";

    const row = await db.providerKey.upsert({
      where: { userId_provider: { userId: user.id, provider: "kilo" } },
      create: {
        userId: user.id,
        provider: "kilo",
        encryptedKey,
        keyHint,
        baseUrl: null,
        models: null,
        isActive: true,
      },
      update: {
        encryptedKey,
        keyHint,
        isActive: true,
      },
    });

    await audit(
      user.id,
      "provider_key_save",
      "provider=kilo via=device_flow",
      getClientIp(req),
    );

    const baseDto = toProviderKeyDTO(row);
    const cfg = parseModelsColumn(row.models);
    return ok({
      status: "authorized",
      key: {
        ...baseDto,
        models: cfg.length ? cfg.map((m) => m.id) : baseDto.models,
        modelsConfig: cfg.length ? cfg : undefined,
      },
    });
  } catch (err) {
    if (err instanceof KiloAuthError) {
      return apiError(err.message, err.status, { code: err.code });
    }
    throw err;
  }
});
