import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import { queueMessageSchema } from "@/lib/validation";
import {
  enqueueUserTurn,
  hasQueuedUserTurn,
  removeQueuedUserTurn,
} from "@/lib/ai/user-queue";
import { parseMentions } from "@/lib/mentions";
import {
  buildMentionContext,
  extractAttachmentPreview,
  resolveAttachments,
} from "@/lib/ai/executor";
import { wrapMentionContext } from "@/lib/ai/mention-context";
import { isAgentRunning } from "@/lib/agent-abort";
import { withErrorHandler, parseJson, ok, apiError } from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";

const queueEditSchema = z.object({
  conversationId: z.string().trim().min(1).max(64),
  messageId: z.string().trim().uuid(),
  message: z.string().trim().min(1).max(200000),
});

const queueCancelSchema = z.object({
  conversationId: z.string().trim().min(1).max(64),
  messageId: z.string().trim().uuid(),
});

async function buildQueueContent(
  userId: string,
  conversationId: string,
  message: string,
  attachmentIds: string[],
): Promise<{ augmentedMessage: string; attachmentsJson: string | null }> {
  const resolvedAtts = await resolveAttachments(attachmentIds, userId, conversationId);
  const mentions = parseMentions(message);
  let augmentedMessage = message;
  if (mentions.length > 0) {
    const { contextBlock } = await buildMentionContext(userId, mentions, conversationId);
    if (contextBlock) {
      augmentedMessage = wrapMentionContext(contextBlock, message);
    }
  }
  if (resolvedAtts.length > 0) {
    const previews = resolvedAtts.map((a) => extractAttachmentPreview(a));
    augmentedMessage += "\n\n## Attached files\n" + previews.join("\n\n");
  }
  const attachmentsJson = resolvedAtts.length > 0
    ? JSON.stringify(resolvedAtts.map((a) => ({ id: a.id, name: a.name, type: a.type, size: a.size })))
    : null;
  return { augmentedMessage, attachmentsJson };
}

async function hasSubsequentAssistantResponse(
  conversationId: string,
  messageId: string,
): Promise<boolean> {
  // Timestamps have millisecond resolution, so an assistant reply can share
  // the queued turn's createdAt. SQLite's implicit rowid records insertion
  // order and breaks that tie deterministically.
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT m."id" AS id
    FROM "Message" m
    WHERE m."conversationId" = ${conversationId}
      AND m."role" = 'assistant'
      AND m.rowid > (SELECT rowid FROM "Message" WHERE "id" = ${messageId})
      AND length(trim(m."content")) > 0
    LIMIT 1
  `;
  return rows.length > 0;
}

/**
 * POST /api/agents/chat/queue
 *
 * Queue a user message into an ALREADY-RUNNING agent loop WITHOUT interrupting
 * it. The row is persisted first (durable + visible in the transcript with the
 * client's own message id, so a local append + server refresh dedupe cleanly);
 * then the turn id is recorded in the in-memory queue. The running executor
 * drains that queue at its next iteration top and keeps iterating to answer
 * it. If no run is active (the turn missed the teardown, or the queue POST
 * landed on a different instance than the executor), the row simply sits
 * unanswered and the client's fallback auto-sends it on the next stop
 * transition.
 */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();

  const limited = await withRateLimit(req, `chat:${user.id}`, RATE_LIMITS.chat);
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (!body || typeof body !== "object") return apiError("Invalid JSON body.", 400);

  const parsed = queueMessageSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid queue request.", 400, { details: parsed.error.flatten() });
  }
  const { conversationId, message, messageId, attachmentIds } = parsed.data;

  // Verify conversation ownership
  const conversation = await db.conversation.findUnique({
    where: { id: conversationId },
    select: { userId: true },
  });
  if (!conversation || conversation.userId !== user.id) {
    return apiError("Conversation not found.", 404);
  }

  // Resolve attachments (ownership-scoped) and expand @mentions exactly like
  // the chat route's executeChat, so the stored row reflects what the model
  // will actually see: @file:<path> context inlined, attachment previews
  // appended. The @agent systemPromptOverride cannot apply — the running run
  // already built its system prompt.
  const { augmentedMessage, attachmentsJson } = await buildQueueContent(
    user.id,
    conversationId,
    message,
    attachmentIds ?? [],
  );

  // Persist the user turn as a real row so the running loop's delta history
  // fetch sees it next iteration and the transcript reflects it immediately.
  let inserted = false;
  try {
    await db.message.create({
      data: {
        id: messageId,
        conversationId,
        role: "user",
        content: augmentedMessage,
        attachments: attachmentsJson,
      },
    });
    inserted = true;
  } catch (err) {
    // The client's end-of-run fallback re-send (chat route, SAME messageId)
    // may have landed first — the row is already durable, which is all this
    // route provides. Idempotent success; do NOT enqueue a marker: the run
    // that created the row already has the turn in its history.
    if ((err as { code?: string })?.code !== "P2002") throw err;
    // Defend in depth: the pre-existing row must belong to THIS conversation
    // (a foreign messageId — e.g. a stale client retry — must not leak a
    // marker or a row into a conversation it was never queued for).
    const existing = await db.message.findUnique({
      where: { id: messageId },
      select: { conversationId: true },
    });
    if (!existing || existing.conversationId !== conversationId) {
      return apiError("Message id already exists in another conversation.", 409);
    }
  }

  if (inserted) {
    // Record the id so the executor refuses to terminate on a final answer
    // while this turn is still unprocessed (and drains it into history).
    // On overflow (queue full) the row is rolled back so the client's
    // end-of-run fallback owns it — silently dropping it from the registry
    // would leave a persisted turn unanswered forever.
    if (!enqueueUserTurn(user.id, conversationId, messageId)) {
      try {
        await db.message.delete({ where: { id: messageId } });
      } catch (err) {
        console.error(`[chat/queue] rollback delete failed for ${messageId}:`, err);
      }
      return apiError(
        "Too many queued messages — wait for the current run to answer them, then try again.",
        429,
      );
    }
  }

  return ok({ queued: true, messageId });
});

/**
 * PATCH /api/agents/chat/queue
 * Edit a queued user message while it is still pending (not yet picked up by
 * the running executor or fallback-dispatched).
 */
export const PATCH = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();
  const limited = await withRateLimit(req, `chat:${user.id}`, RATE_LIMITS.chat);
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (!body || typeof body !== "object") return apiError("Invalid JSON body.", 400);

  const parsed = queueEditSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid queue edit request.", 400, { details: parsed.error.flatten() });
  }
  const { conversationId, messageId, message } = parsed.data;

  const conversation = await db.conversation.findUnique({
    where: { id: conversationId },
    select: { userId: true },
  });
  if (!conversation || conversation.userId !== user.id) {
    return apiError("Conversation not found.", 404);
  }

  const existing = await db.message.findUnique({
    where: { id: messageId },
    select: { id: true, conversationId: true, role: true, attachments: true, createdAt: true },
  });
  if (!existing || existing.conversationId !== conversationId || existing.role !== "user") {
    return apiError("Queued message not found.", 404);
  }

  if (
    (isAgentRunning(conversationId) && !hasQueuedUserTurn(user.id, conversationId, messageId)) ||
    (await hasSubsequentAssistantResponse(conversationId, messageId))
  ) {
    return apiError("Queued message is already being processed.", 409);
  }

  let existingAttachmentIds: string[] = [];
  if (existing.attachments) {
    try {
      const parsedAtts = JSON.parse(existing.attachments) as Array<{ id?: string }>;
      if (Array.isArray(parsedAtts)) {
        existingAttachmentIds = parsedAtts.map((a) => a.id).filter((id): id is string => typeof id === "string");
      }
    } catch {
      existingAttachmentIds = [];
    }
  }

  const { augmentedMessage } = await buildQueueContent(
    user.id,
    conversationId,
    message,
    existingAttachmentIds,
  );

  await db.message.update({
    where: { id: messageId },
    data: { content: augmentedMessage },
  });

  return ok({ updated: true, messageId, content: augmentedMessage });
});

/**
 * DELETE /api/agents/chat/queue
 * Cancel a queued user message if it has not been drained by the executor yet.
 */
export const DELETE = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();
  const limited = await withRateLimit(req, `chat:${user.id}`, RATE_LIMITS.chat);
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (!body || typeof body !== "object") return apiError("Invalid JSON body.", 400);

  const parsed = queueCancelSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid queue cancel request.", 400, { details: parsed.error.flatten() });
  }
  const { conversationId, messageId } = parsed.data;

  const conversation = await db.conversation.findUnique({
    where: { id: conversationId },
    select: { userId: true },
  });
  if (!conversation || conversation.userId !== user.id) {
    return apiError("Conversation not found.", 404);
  }

  const existing = await db.message.findUnique({
    where: { id: messageId },
    select: { id: true, conversationId: true, role: true, createdAt: true },
  });
  if (!existing || existing.conversationId !== conversationId || existing.role !== "user") {
    removeQueuedUserTurn(user.id, conversationId, messageId);
    return ok({ cancelled: true, messageId });
  }

  const removedFromQueue = removeQueuedUserTurn(user.id, conversationId, messageId);
  if (
    (!removedFromQueue && isAgentRunning(conversationId)) ||
    (await hasSubsequentAssistantResponse(conversationId, messageId))
  ) {
    return apiError("Queued message is already being processed.", 409);
  }

  await db.message.delete({ where: { id: messageId } });
  return ok({ cancelled: true, messageId });
});