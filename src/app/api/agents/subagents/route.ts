import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import {
  createSubagent,
  getSubagents,
  type Subagent,
} from "@/lib/ai/subagents";
import type { AgentMode } from "@/lib/types";
import { CONTEXT_PERCENT_BOUNDS } from "@/lib/ai/context-budget";
import {
  withErrorHandler,
  parseJson,
  apiError,
  unauthorized,
  ok,
  audit,
} from "@/app/api/_lib/helpers";

/**
 * Subagent management API.
 *
 *   GET  /api/agents/subagents?conversationId=<id>
 *        → { subagents: Subagent[] }   (newest first, this user only)
 *
 *   POST /api/agents/subagents   body { conversationId, name, task, systemPrompt? }
 *        → { subagent }   (created with status="pending"; background run kicked off)
 */

export const dynamic = "force-dynamic";

const createSchema = z.object({
  conversationId: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(120),
  task: z.string().trim().min(1).max(16_000),
  systemPrompt: z.string().trim().max(16_000).optional(),
  contextConfig: z
    .object({
      pruneProtectPercent: z
        .number()
        .int()
        .min(CONTEXT_PERCENT_BOUNDS.pruneProtectPercent.min)
        .max(CONTEXT_PERCENT_BOUNDS.pruneProtectPercent.max)
        .optional(),
      compactionBufferPercent: z
        .number()
        .int()
        .min(CONTEXT_PERCENT_BOUNDS.compactionBufferPercent.min)
        .max(CONTEXT_PERCENT_BOUNDS.compactionBufferPercent.max)
        .optional(),
      outputTokenCapPercent: z
        .number()
        .int()
        .min(CONTEXT_PERCENT_BOUNDS.outputTokenCapPercent.min)
        .max(CONTEXT_PERCENT_BOUNDS.outputTokenCapPercent.max)
        .optional(),
      tailTurns: z
        .number()
        .int()
        .min(CONTEXT_PERCENT_BOUNDS.tailTurns.min)
        .max(CONTEXT_PERCENT_BOUNDS.tailTurns.max)
        .optional(),
    })
    .optional(),
});

async function verifyConversationOwnership(
  userId: string,
  conversationId: string,
): Promise<{ id: string; mode: string } | null> {
  const conv = await db.conversation.findUnique({
    where: { id: conversationId },
    select: { id: true, userId: true, mode: true },
  });
  return conv && conv.userId === userId ? { id: conv.id, mode: conv.mode } : null;
}

export const GET = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `subagents:${user.id}`, {
    capacity: 60,
    refillPerSec: 1,
  });
  if (limited) return limited;

  const url = new URL(req.url);
  const conversationId = url.searchParams.get("conversationId") || "";
  if (!conversationId) return apiError("Missing conversationId query.", 400);

  const owned = await verifyConversationOwnership(user.id, conversationId);
  if (!owned) return apiError("Conversation not found.", 404);

  const subagents = getSubagents(user.id, conversationId);
  return ok({ subagents: subagents.map(toDTO) });
});

export const POST = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `subagents:${user.id}`, {
    capacity: 10,
    refillPerSec: 10 / 60,
  });
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (!body) return apiError("Invalid JSON body.", 400);
  const parsed = createSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid payload.", 400, { details: parsed.error.flatten() });
  }
  const d = parsed.data;

  const conv = await verifyConversationOwnership(user.id, d.conversationId);
  if (!conv) return apiError("Conversation not found.", 404);

  const agentMode = (conv.mode as AgentMode) || "agent";
  const sa = createSubagent(user.id, d.conversationId, {
    name: d.name,
    task: d.task,
    systemPrompt: d.systemPrompt,
    agentMode,
    readOnly: agentMode === "architect",
    contextConfig: d.contextConfig,
  });

  try {
    await audit(
      user.id,
      "subagent_create",
      JSON.stringify({
        conversationId: d.conversationId,
        id: sa.id,
        name: sa.name,
      }),
    );
  } catch {
    /* ignore audit failures */
  }

  return ok({ subagent: toDTO(sa) });
});

/** Strip internal fields and shape the wire DTO. */
function toDTO(sa: Subagent): Subagent {
  return {
    id: sa.id,
    conversationId: sa.conversationId,
    userId: sa.userId,
    name: sa.name,
    task: sa.task,
    systemPrompt: sa.systemPrompt,
    status: sa.status,
    result: sa.result,
    error: sa.error,
    partial: sa.partial,
    pendingPermission: sa.pendingPermission,
    contextWindow: sa.contextWindow,
    maxInputTokens: sa.maxInputTokens,
    promptTokens: sa.promptTokens,
    promptTokensEstimated: sa.promptTokensEstimated,
    completionTokens: sa.completionTokens,
    cacheReads: sa.cacheReads,
    cacheWrites: sa.cacheWrites,
    compactionCount: sa.compactionCount,
    createdAt: sa.createdAt,
    updatedAt: sa.updatedAt,
    completedAt: sa.completedAt,
  };
}
