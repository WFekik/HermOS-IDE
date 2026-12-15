import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import {
  browserEvents,
  type BrowserActivityEvent,
  type BrowserCursorEvent,
  type BrowserDownloadItem,
  type BrowserSession,
} from "@/lib/browser";
import { withErrorHandler } from "@/app/api/_lib/helpers";
import { withRateLimit, RATE_LIMITS } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const MAX_BROWSER_EVENT_CONNS_PER_USER = 4;
const activeBrowserEventConnsByUser = new Map<string, Array<{ id: string }>>();

export const GET = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();

  const limited = await withRateLimit(req, `browser-events:${user.id}`, RATE_LIMITS.chat);
  if (limited) return limited;

  const existingConns = activeBrowserEventConnsByUser.get(user.id);
  if (existingConns && existingConns.length >= MAX_BROWSER_EVENT_CONNS_PER_USER) {
    return new Response("Too many browser-event connections", {
      status: 429,
      headers: { "Retry-After": "5" },
    });
  }

  const encoder = new TextEncoder();
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let activeConnId: string | null = null;
  let onChange: ((payload?: { sessionKey?: string; session?: BrowserSession | null }) => void) | null = null;
  let onActivity: ((payload?: BrowserActivityEvent) => void) | null = null;
  let onCursor: ((payload?: BrowserCursorEvent) => void) | null = null;
  let onDownload: ((payload?: { sessionKey?: string; downloadsDir?: string; file?: BrowserDownloadItem }) => void) | null = null;
  let onConsole: ((payload?: { sessionKey?: string; entry?: unknown }) => void) | null = null;

  const belongsToUser = (sessionKey?: string) => {
    const key = sessionKey ?? "";
    return key === user.id || key.startsWith(user.id + ":");
  };

  const cleanup = () => {
    if (onChange) {
      browserEvents.off("change", onChange);
      onChange = null;
    }
    if (onActivity) {
      browserEvents.off("activity", onActivity);
      onActivity = null;
    }
    if (onCursor) {
      browserEvents.off("cursor", onCursor);
      onCursor = null;
    }
    if (onDownload) {
      browserEvents.off("download", onDownload);
      onDownload = null;
    }
    if (onConsole) {
      browserEvents.off("console", onConsole);
      onConsole = null;
    }
    if (heartbeat !== null) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    if (activeConnId) {
      const conns = activeBrowserEventConnsByUser.get(user.id);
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
      const conns = activeBrowserEventConnsByUser.get(user.id) ?? [];
      conns.push({ id: activeConnId });
      activeBrowserEventConnsByUser.set(user.id, conns);
      const enqueueJson = (obj: Record<string, unknown>) => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
        } catch {
          /* stream already closed */
        }
      };

      onChange = (payload) => {
        if (!belongsToUser(payload?.sessionKey)) return;
        const s = payload?.session;
        const sessionKey = payload?.sessionKey ?? user.id;
        if (s) {
          enqueueJson({
            type: "change",
            sessionKey,
            id: s.id,
            url: s.url,
            title: s.title,
            trust: s.trust,
            seq: s.seq,
          });
        } else {
          enqueueJson({ type: "change", sessionKey, closed: true });
        }
      };

      onActivity = (payload) => {
        if (!payload || !belongsToUser(payload.sessionKey)) return;
        enqueueJson({
          type: "activity",
          sessionKey: payload.sessionKey,
          scopeKey: payload.scopeKey,
          runId: payload.runId,
          active: payload.active,
          source: payload.source,
          tool: payload.tool,
          url: payload.url,
          conversationId: payload.conversationId,
          parentConversationId: payload.parentConversationId,
        });
      };

      onCursor = (payload) => {
        if (!payload || !belongsToUser(payload.sessionKey)) return;
        enqueueJson({
          type: "cursor",
          sessionKey: payload.sessionKey,
          action: payload.action,
          x: payload.x,
          y: payload.y,
          ...(payload.width !== undefined ? { width: payload.width } : {}),
          ...(payload.height !== undefined ? { height: payload.height } : {}),
          ...(payload.deltaX !== undefined ? { deltaX: payload.deltaX } : {}),
          ...(payload.deltaY !== undefined ? { deltaY: payload.deltaY } : {}),
          ...(payload.direction !== undefined ? { direction: payload.direction } : {}),
          ...(payload.label !== undefined ? { label: payload.label } : {}),
          ts: payload.ts,
        });
      };

      onDownload = (payload) => {
        if (!payload || !belongsToUser(payload.sessionKey) || !payload.file) return;
        enqueueJson({
          type: "download",
          sessionKey: payload.sessionKey,
          ...(payload.downloadsDir || payload.file.downloadsDir
            ? { downloadsDir: payload.downloadsDir ?? payload.file.downloadsDir }
            : {}),
          file: payload.file,
        });
      };

      onConsole = (payload) => {
        if (!payload || !belongsToUser(payload.sessionKey)) return;
        enqueueJson({ type: "console", sessionKey: payload.sessionKey, entry: payload.entry });
      };

      browserEvents.on("change", onChange);
      browserEvents.on("activity", onActivity);
      browserEvents.on("cursor", onCursor);
      browserEvents.on("download", onDownload);
      browserEvents.on("console", onConsole);

      heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": keepalive\n\n"));
        } catch {
          /* stream closed */
        }
      }, 15_000);

      req.signal.addEventListener("abort", () => {
        cleanup();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      });
    },
    cancel() {
      cleanup();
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
