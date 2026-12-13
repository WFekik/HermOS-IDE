import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { withErrorHandler, ok, apiError, unauthorized } from "@/app/api/_lib/helpers";
import { getBrowserSession } from "@/lib/browser";
import {
  ensureStreamPort,
  getDesiredStreamFormat,
  subscribeBrowserStream,
  type BrowserStreamEvent,
} from "@/lib/browser-stream";
import { resolveRequestBrowserKey } from "@/app/api/browser/_lib";

export const dynamic = "force-dynamic";

export const GET = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }

  const limited = await withRateLimit(req, `browser-stream:${user.id}`, {
    capacity: 30,
    refillPerSec: 2,
  });
  if (limited) return limited;

  const sessionKey = resolveRequestBrowserKey(req, user.id);

  if (req.nextUrl.searchParams.get("mode") === "info") {
    if (!getBrowserSession(sessionKey)) {
      return apiError("No active browser session.", 404);
    }
    try {
      const port = await ensureStreamPort(sessionKey);
      const format = getDesiredStreamFormat();
      return ok({
        port,
        wsUrl: `ws://127.0.0.1:${port}/?pacing=ack`,
        format,
      });
    } catch (e) {
      return apiError(e instanceof Error ? e.message : "Failed to enable browser live stream.", 422);
    }
  }

  const encoder = new TextEncoder();
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let unsubscribe: (() => void) | null = null;

  const cleanup = () => {
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
    if (heartbeat !== null) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  };

  const stream = new ReadableStream({
    start(controller) {
      const send = (evt: BrowserStreamEvent) => {
        try {
          // Backpressure: drop live frames for a stalled SSE client instead
          // of buffering multi-MB base64 payloads without bound.
          if (
            evt.type === "frame" &&
            controller.desiredSize !== null &&
            controller.desiredSize < -1_000_000
          ) {
            return;
          }
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(evt)}\n\n`));
        } catch {
          /* stream closed */
        }
      };

      unsubscribe = subscribeBrowserStream(sessionKey, send);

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
