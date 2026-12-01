import { randomUUID } from "crypto";
import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { getActiveWorkspace, ensureDefaultWorkspace } from "@/lib/workspace";
import {
  addGlobalWatchHook,
  subscribeToFileWatch,
  type FileWatchEvent,
} from "@/lib/file-watcher";
import { notifyLspFileChanged } from "@/lib/lsp/client-manager";
import { unauthorized, apiError, enforceLoopbackRequest } from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEARTBEAT_MS = 15_000;
const MAX_CONNS_PER_USER = 4;

interface ActiveConn {
  id: string;
  userId: string;
  tabKey: string;
  cleanup: () => void;
  closed: boolean;
}

const g = globalThis as unknown as {
  __hermosWatchConns?: Map<string, ActiveConn[]>;
  __hermosLspWatchHooked?: boolean;
};

const activeConnsByUser = (g.__hermosWatchConns ??= new Map<string, ActiveConn[]>());

// Bridge disk changes to TypeScript & stdio LSP caches once per process.
if (!g.__hermosLspWatchHooked) {
  g.__hermosLspWatchHooked = true;
  addGlobalWatchHook((workspaceRoot, ev) => {
    if (!ev.path || ev.path === ".") return;
    const mapped =
      ev.event === "delete"
        ? "delete"
        : ev.event === "rename"
          ? "rename"
          : "change";
    notifyLspFileChanged(workspaceRoot, ev.path, mapped);
  });
}

/**
 * GET /api/workspace/watch?clientId=<optional>
 *
 * Streams debounced workspace file-watch events over SSE.
 * Tracks per-tab client connections cleanly (up to 4 concurrent tabs/windows per user)
 * and cleans up heartbeat timers + watcher subscriptions on cancel or abort.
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

  let ws = await getActiveWorkspace(user.id);
  if (!ws) ws = await ensureDefaultWorkspace(user.id);

  if (!ws.rootDir) {
    return apiError("No workspace root available.", 500);
  }

  const clientParam = new URL(req.url).searchParams.get("clientId")?.trim();
  const tabKey = clientParam ? `${user.id}:${clientParam.slice(0, 64)}` : `${user.id}:${randomUUID()}`;
  const encoder = new TextEncoder();
  const userId = user.id;
  const rootDir = ws.rootDir;

  // Replace existing connection with the same tabKey, or cap total per-user sockets cleanly.
  const userList = activeConnsByUser.get(userId) ?? [];
  for (let i = userList.length - 1; i >= 0; i--) {
    if (userList[i].tabKey === tabKey) {
      userList[i].cleanup();
    }
  }
  const remaining = activeConnsByUser.get(userId) ?? [];
  while (remaining.length >= MAX_CONNS_PER_USER) {
    const oldest = remaining.shift();
    oldest?.cleanup();
  }

  let activeCleanup: (() => void) | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const connId = randomUUID();
      let heartbeat: NodeJS.Timeout | null = null;
      let unsubscribe: (() => void) | null = null;

      const conn: ActiveConn = {
        id: connId,
        userId,
        tabKey,
        closed: false,
        cleanup: () => {
          if (conn.closed) return;
          conn.closed = true;
          if (heartbeat) {
            clearInterval(heartbeat);
            heartbeat = null;
          }
          if (req.signal) {
            req.signal.removeEventListener("abort", onAbort);
          }
          if (unsubscribe) {
            try {
              unsubscribe();
            } catch {
              /* ignore */
            }
            unsubscribe = null;
          }
          const list = activeConnsByUser.get(userId);
          if (list) {
            const next = list.filter((c) => c.id !== connId);
            if (next.length === 0) activeConnsByUser.delete(userId);
            else activeConnsByUser.set(userId, next);
          }
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        },
      };

      const onAbort = () => conn.cleanup();
      activeCleanup = conn.cleanup;

      const list = activeConnsByUser.get(userId) ?? [];
      list.push(conn);
      activeConnsByUser.set(userId, list);

      const safeEnqueue = (bytes: Uint8Array): boolean => {
        if (conn.closed) return false;
        try {
          controller.enqueue(bytes);
          return true;
        } catch {
          conn.cleanup();
          return false;
        }
      };

      const onEvent = (event: FileWatchEvent): void => {
        if (conn.closed) return;
        safeEnqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      };

      unsubscribe = subscribeToFileWatch(userId, rootDir, onEvent);

      heartbeat = setInterval(() => {
        if (conn.closed) return;
        safeEnqueue(encoder.encode(`: keepalive\n\n`));
      }, HEARTBEAT_MS);

      if (req.signal) {
        if (req.signal.aborted) {
          conn.cleanup();
          return;
        }
        req.signal.addEventListener("abort", onAbort, { once: true });
      }

      safeEnqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            path: ".",
            event: "ready",
            timestamp: Date.now(),
          })}\n\n`,
        ),
      );
    },
    cancel() {
      activeCleanup?.();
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
}
