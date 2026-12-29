import { initCommandDelivery } from "@/lib/ai/command-delivery";
initCommandDelivery();
import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { chatRequestSchema } from "@/lib/validation";
import { executeChat } from "@/lib/ai/executor";
import { cancelPendingForConversation } from "@/lib/permissions-prompt";
import { cancelPendingQuestionsForConversation } from "@/lib/question-prompt";
import { registerAgentAbort, unregisterAgentAbort } from "@/lib/agent-abort";
import type { ChatRequest, ChatStreamEvent, ProviderId } from "@/lib/types";
import { withRateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { consumeWakeGrant } from "@/lib/ai/subagent-delivery";
import { isLocalProvider } from "@/lib/ai/providers";
import { db } from "@/lib/db";
import { StreamCoalescer } from "@/lib/ai/stream-coalescer";
import { withErrorHandler, parseJson, apiError } from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";
export const maxDuration = 3600; // 1 hour — let the agent work as long as needed

const pluginActionSchema = z.object({
  action: z.literal("execute_plugin_tool"),
  pluginName: z.string().trim().min(1).max(120).refine((s) => !s.includes("/") && !s.includes("\\") && !s.includes(".."), {
    message: "Invalid plugin name",
  }),
  toolName: z.string().trim().min(1).max(120).refine((s) => !s.includes("/") && !s.includes("\\"), {
    message: "Invalid tool name",
  }),
  args: z.record(z.string(), z.unknown()).default({}),
});

export const POST = withErrorHandler(async (req: NextRequest): Promise<Response> => {
  const user = await requireUser();

  // Parse and rate limit before branching so invalid payloads count against quotas.
  const body = await parseJson<Record<string, unknown>>(req);

  // Server-authorized autoWake sentinel: one-time rate-limit exemption via server wake grant.
  const grantedWake =
    body !== null &&
    body.autoWake === true &&
    typeof body.conversationId === "string" &&
    consumeWakeGrant(user.id, body.conversationId);

  if (!grantedWake) {
    const limited = await withRateLimit(req, `chat:${user.id}`, RATE_LIMITS.chat);
    if (limited) return limited;
  }

  // Deduplicate autoWake: return empty SSE stream if wake grant is already consumed.
  if (body?.autoWake === true && !grantedWake) {
    const encoder = new TextEncoder();
    const noop = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(": noop\n\n"));
        controller.close();
      },
    });
    return new Response(noop, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  }

  if (!body) return apiError("Invalid JSON body.", 400);

  // If this is a plugin testing action, handle synchronously.
  // Validated with the same strictness as chat requests: plugin/tool names are
  // allowlisted (1..120 chars, no path separators) and args must be a record.
  // This branch shares the `chat:` rate-limit bucket by design (it exercises
  // the agent runtime), but it must NOT bypass validation.
  if (body.action === "execute_plugin_tool") {
    const pluginParsed = pluginActionSchema.safeParse(body);
    if (!pluginParsed.success) {
      return apiError("Invalid plugin tool request.", 400, {
        details: pluginParsed.error.flatten(),
      });
    }
    const { pluginName, toolName, args } = pluginParsed.data;
    try {
      const { loadPluginTools, executePluginTool } = await import("@/lib/plugins/plugin-runtime");
      const tools = await loadPluginTools(user.id);
      const target = tools.find(
        (t) => t.pluginName?.toLowerCase() === pluginName.toLowerCase() &&
               t.name.toLowerCase() === toolName.toLowerCase()
      );
      if (!target) {
        return new Response(JSON.stringify({ ok: false, error: "Plugin tool not found." }), { status: 404 });
      }
      const res = await executePluginTool(target, args ?? {});
      return new Response(JSON.stringify({ ok: true, result: res }));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return new Response(JSON.stringify({ ok: false, error: message }), { status: 500 });
    }
  }

  const parsed = chatRequestSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid chat request.", 400, {
      details: parsed.error.flatten(),
    });
  }
  const chatReq: ChatRequest = parsed.data;

  // Server-side AbortController for this conversation session.
  // Aborted on explicit user request (POST /api/agents/chat/stop) or when
  // the provider goes silent for 5 consecutive minutes (inactivity timeout).
  // Does NOT abort on client disconnect / browser hard refresh.
  const abortController = new AbortController();

  // Rolling inactivity timeout: aborts ONLY if the provider goes completely silent for
  // the inactivity window. `stream_heartbeat` (emitted by the executor every 5s
  // for the whole run) counts as activity — long silent tool executions
  // (subagents, builds, browser automation) must never be killed mid-work.
  // Local offline servers get no deadline here: prompt prefill of a large
  // context can be silent for a long time while the server is still working,
  // and the stream reader already enforces an activity-based timeout once
  // tokens start flowing.
  // Read only baseUrl from DB to avoid decrypt/OAuth network refresh before opening SSE.
  const providerBaseUrl =
    isLocalProvider(chatReq.provider)
      ? null
      : (
          await db.providerKey
            .findUnique({
              where: { userId_provider: { userId: user.id, provider: chatReq.provider as ProviderId } },
              select: { baseUrl: true },
            })
            .catch(() => null)
        )?.baseUrl ?? null;
  const isLocal = isLocalProvider(chatReq.provider, providerBaseUrl);
  const inactivityTimeoutMs = isLocal ? 0 : 300_000;
  let inactivityTimer: ReturnType<typeof setTimeout> | null = null;
  let inactivityAborted = false;
  const resetInactivityTimer = () => {
    if (inactivityTimer) clearTimeout(inactivityTimer);
    inactivityTimer = null;
    if (inactivityTimeoutMs <= 0) return;
    inactivityTimer = setTimeout(() => {
      inactivityAborted = true;
      abortController.abort();
    }, inactivityTimeoutMs);
  };

  resetInactivityTimer();

  registerAgentAbort(chatReq.conversationId, abortController);

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      // Send immediate comment to flush proxy buffering headers
      try {
        controller.enqueue(encoder.encode(": connected\n\n"));
      } catch {
        closed = true;
      }
      const writeEvent = (event: ChatStreamEvent) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        } catch {
          closed = true;
        }
      };
      // Token deltas are coalesced into ~40ms frames; tool/lifecycle events
      // flush first so their ordering is never interleaved with buffered text.
      const coalescer = new StreamCoalescer(writeEvent);
      const emit = (event: ChatStreamEvent) => {
        resetInactivityTimer();
        if (coalescer.push(event)) return;
        coalescer.flush();
        writeEvent(event);
      };
      // Heartbeat keepalive (some proxies close idle SSE)
      const heartbeat = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`: keepalive\n\n`));
        } catch {
          closed = true;
        }
      }, 3_000); // Every 3s — prevents proxy timeout on idle SSE during long tool execution

      try {
        await executeChat({
          user: { id: user.id },
          req: chatReq,
          emit,
          signal: abortController.signal,
        });
      } catch (e) {
        if (abortController.signal.aborted && inactivityAborted) {
          const timeoutMinutes = Math.round(inactivityTimeoutMs / 60_000);
          emit({ type: "error", message: `Provider went silent for ${timeoutMinutes} minutes. Try again or use a different model.`, code: "PROVIDER_TIMEOUT" });
        } else if (abortController.signal.aborted) {
          emit({ type: "error", message: "Agent stopped.", code: "ABORTED" });
        } else {
          const msg = e instanceof Error ? e.message : "Executor crashed.";
          emit({ type: "error", message: msg, code: "EXECUTOR_CRASH" });
        }
      } finally {
        coalescer.flush();
        clearInterval(heartbeat);
        if (inactivityTimer) clearTimeout(inactivityTimer);
        unregisterAgentAbort(chatReq.conversationId, abortController);
        cancelPendingForConversation(chatReq.conversationId, { excludeSubagents: true });
        cancelPendingQuestionsForConversation(chatReq.conversationId);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
        closed = true;
      }
    },
    cancel() {
      /* Client disconnected or hard refreshed — background agent execution continues */
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
});

