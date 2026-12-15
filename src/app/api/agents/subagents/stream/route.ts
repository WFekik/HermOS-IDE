import { initCommandDelivery } from "@/lib/ai/command-delivery";
initCommandDelivery();
import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import { getSubagents } from "@/lib/ai/subagents";
import {
  subscribeSubagentUpdates,
  subscribeSubagentPartials,
  subscribeSubagentWake,
  getSession,
} from "@/lib/ai/subagent-session";
import { apiError, unauthorized, enforceLoopbackRequest } from "@/app/api/_lib/helpers";
import { hasPendingWakeGrant } from "@/lib/ai/subagent-delivery";

export const dynamic = "force-dynamic";

const MAX_SUBAGENT_STREAM_CONNS_PER_USER = 4;
const activeSubagentStreamConnsByUser = new Map<string, Array<{ id: string }>>();

/**
 * GET /api/agents/subagents/stream?conversationId=<id>
 *
 * SSE endpoint that streams subagent updates live. On every update to any
 * subagent in the conversation, the full subagents array is pushed to all
 * connected clients — no polling needed.
 *
 * Events:
 *   event: snapshot   — initial state on connect
 *   event: update     — any subagent created, updated, or deleted
 *   event: partial    — token-level live draft of a running subagent's current
 *                       turn (independent of the full-array `update` events)
 *   event: wake       — all deferred subagents delivered; client should launch
 *                       the sentinel autoWake chat run to synthesize the answer
 *   : keepalive       — every 15s to prevent proxy timeouts
 *
 * Tool approvals are NOT served here: they are user-scoped and live on
 * /api/agents/subagents/permissions/stream.
 */
export async function GET(req: NextRequest): Promise<Response> {
  const blocked = enforceLoopbackRequest(req);
  if (blocked) return blocked;
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }

  const limited = await withRateLimit(req, `subagents-stream:${user.id}`, {
    capacity: 60,
    refillPerSec: 1,
  });
  if (limited) return limited;

  const existingConns = activeSubagentStreamConnsByUser.get(user.id);
  if (existingConns && existingConns.length >= MAX_SUBAGENT_STREAM_CONNS_PER_USER) {
    return new Response("Too many subagent-stream connections", {
      status: 429,
      headers: { "Retry-After": "5" },
    });
  }

  const url = new URL(req.url);
  const conversationId = url.searchParams.get("conversationId") || "";
  if (!conversationId) return apiError("Missing conversationId query.", 400);
  const typesParam = url.searchParams.get("types") || "all";
  const wantedTypes = new Set(typesParam.split(",").map((s) => s.trim().toLowerCase()));
  const wantAll = wantedTypes.has("all");
  const wantUpdates = wantAll || wantedTypes.has("update") || wantedTypes.has("snapshot");
  const wantPartials = wantAll || wantedTypes.has("partial");
  const wantWake = wantAll || wantedTypes.has("wake");

  const conv = await db.conversation.findUnique({
    where: { id: conversationId },
    select: { id: true, userId: true },
  });
  if (!conv || conv.userId !== user.id) {
    return apiError("Conversation not found.", 404);
  }

  const encoder = new TextEncoder();
  let cleanup: (() => void) | undefined;
  let cleanupPartials: (() => void) | undefined;
  let cleanupWake: (() => void) | undefined;
  let heartbeatInterval: ReturnType<typeof setInterval> | undefined;
  let updateTimer: ReturnType<typeof setTimeout> | null = null;
  let partialTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let activeConnId: string | null = null;

  const teardown = () => {
    if (closed) return;
    closed = true;
    if (updateTimer) { clearTimeout(updateTimer); updateTimer = null; }
    if (partialTimer) { clearTimeout(partialTimer); partialTimer = null; }
    cleanup?.();
    cleanupPartials?.();
    cleanupWake?.();
    if (heartbeatInterval) { clearInterval(heartbeatInterval); heartbeatInterval = undefined; }
    if (activeConnId) {
      const conns = activeSubagentStreamConnsByUser.get(user.id);
      if (conns) {
        const idx = conns.findIndex((c) => c.id === activeConnId);
        if (idx >= 0) conns.splice(idx, 1);
      }
      activeConnId = null;
    }
  };

  const stream = new ReadableStream({
    start(controller) {
      activeConnId = crypto.randomUUID();
      const conns = activeSubagentStreamConnsByUser.get(user.id) ?? [];
      conns.push({ id: activeConnId });
      activeSubagentStreamConnsByUser.set(user.id, conns);
      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
          );
        } catch { /* stream may be closed */ }
      };

      if (wantUpdates) {
        const subagents = getSubagents(user.id, conversationId);
        send("snapshot", { subagents });
      }

      // Replay a missed wake: if the delivery watcher published a wake while no
      // client was connected (tab switched / refreshed), (re)emit it at connect
      // time so the auto-synthesis run still fires.
      if (wantWake && hasPendingWakeGrant(user.id, conversationId)) {
        send("wake", { delivered: true });
      }

      if (wantUpdates) {
        // Trailing throttle (100ms): coalesces rapid bursts without starving
        // continuous updates (unlike a resetting debounce).
        let lastUpdateFlush = 0;
        const flushUpdates = () => {
          updateTimer = null;
          lastUpdateFlush = Date.now();
          const updated = getSubagents(user.id, conversationId);
          send("update", { subagents: updated });
        };
        cleanup = subscribeSubagentUpdates(user.id, conversationId, () => {
          if (closed || updateTimer) return;
          const elapsed = Date.now() - lastUpdateFlush;
          if (elapsed >= 100) {
            flushUpdates();
          } else {
            updateTimer = setTimeout(flushUpdates, 100 - elapsed);
          }
        });
      }

      // Token-level streaming: throttle per-conversation at 60ms while tracking
      // all dirty sessionIds in a Set so concurrent subagents never clobber
      // each other's partial updates and fast streams never starve.
      if (wantPartials) {
        const dirtyPartials = new Set<string>();
        let lastPartialFlush = 0;
        const flushPartials = () => {
          partialTimer = null;
          lastPartialFlush = Date.now();
          const ids = Array.from(dirtyPartials);
          dirtyPartials.clear();
          for (const sid of ids) {
            const session = getSession(user.id, sid);
            if (
              session?.partial &&
              session.status !== "completed" &&
              session.status !== "failed"
            ) {
              send("partial", { sessionId: sid, partial: session.partial });
            }
          }
        };
        cleanupPartials = subscribeSubagentPartials(user.id, conversationId, (sessionId) => {
          if (closed) return;
          dirtyPartials.add(sessionId);
          if (partialTimer) return;
          const elapsed = Date.now() - lastPartialFlush;
          if (elapsed >= 60) {
            flushPartials();
          } else {
            partialTimer = setTimeout(flushPartials, 60 - elapsed);
          }
        });
      }

      heartbeatInterval = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(": keepalive\n\n"));
        } catch { /* stream may be closed */ }
      }, 15_000);

      // Wake event: fired once the background delivery watcher has posted every
      // deferred subagent report and is ready for the autoWake synthesis run.
      if (wantWake) {
        cleanupWake = subscribeSubagentWake(user.id, conversationId, () => {
          send("wake", { delivered: true });
        });
      }

      req.signal.addEventListener("abort", () => {
        teardown();
        try { controller.close(); } catch { /* ignore */ }
      }, { once: true });
    },
    cancel() {
      teardown();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
