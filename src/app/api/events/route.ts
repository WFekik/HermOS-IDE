import { initCommandDelivery } from "@/lib/ai/command-delivery";
initCommandDelivery();

import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { db } from "@/lib/db";
import { unauthorized, enforceLoopbackRequest } from "@/app/api/_lib/helpers";
import { withRateLimit } from "@/lib/rate-limit";
import {
  browserEvents,
  type BrowserActivityEvent,
  type BrowserCursorEvent,
  type BrowserDownloadItem,
  type BrowserSession,
} from "@/lib/browser";
import {
  subscribeUserSubagentPermissions,
  getPendingPermissionSessions,
  subscribeSubagentUpdates,
  subscribeSubagentPartials,
  subscribeSubagentWake,
  getSession,
} from "@/lib/ai/subagent-session";
import { getSubagents } from "@/lib/ai/subagents";
import { hasPendingWakeGrant } from "@/lib/ai/subagent-delivery";
import { subscribeTodoUpdates, loadAgentTodosForConversation } from "@/lib/todo-pubsub";
import { getActiveWorkspace, ensureDefaultWorkspace } from "@/lib/workspace";
import {
  addGlobalWatchHook,
  subscribeToFileWatch,
  type FileWatchEvent,
} from "@/lib/file-watcher";
import { notifyLspFileChanged } from "@/lib/lsp/client-manager";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEARTBEAT_MS = 15_000;
const MAX_CONVERSATION_IDS = 5;
const ALLOWED_CHANNELS = new Set([
  "browser",
  "watch",
  "subagentPermissions",
  "subagents",
  "todos",
]);

const MAX_EVENTS_CONNS_PER_USER = 4;

interface ActiveEventConn {
  id: string;
}

const g = globalThis as unknown as {
  __hermosEventConns?: Map<string, ActiveEventConn[]>;
  __hermosLspWatchHooked?: boolean;
};

const activeEventConnsByUser = (g.__hermosEventConns ??= new Map<string, ActiveEventConn[]>());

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

function parseChannels(raw: string | null): Set<string> {
  if (!raw) return new Set(["browser", "subagentPermissions"]);
  const out = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (ALLOWED_CHANNELS.has(trimmed)) out.add(trimmed);
  }
  return out;
}

function parseConversationIds(raw: string | null): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      if (seen.size >= MAX_CONVERSATION_IDS) break;
    }
  }
  return [...seen];
}

/**
 * GET /api/events?channels=...&conversationIds=...
 *
 * Single multiplexed SSE stream replacing 5 separate background EventSources
 * so HTTP/1.1's 6-connection-per-origin pool stays free for chat streams,
 * permission approvals, and interactive fetches.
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

  const limited = await withRateLimit(req, `events:${user.id}`, {
    capacity: 60,
    refillPerSec: 1,
  });
  if (limited) return limited;

  // SSE connection cap: at most MAX_EVENTS_CONNS_PER_USER concurrent
  // streams per user. Reject with 429 + Retry-After when the cap is hit.
  // Entries are removed by the stream teardown, so the stored length is the
  // live connection count.
  const userConns = activeEventConnsByUser.get(user.id);
  if (userConns && userConns.length >= MAX_EVENTS_CONNS_PER_USER) {
    return new Response("Too many event-stream connections", {
      status: 429,
      headers: { "Retry-After": "5" },
    });
  }

  const url = new URL(req.url);
  const channels = parseChannels(url.searchParams.get("channels"));
  const requestedConvIds = parseConversationIds(url.searchParams.get("conversationIds"));

  let ownedConvIds: string[] = [];
  if (
    requestedConvIds.length > 0 &&
    (channels.has("subagents") || channels.has("todos"))
  ) {
    const rows = await db.conversation.findMany({
      where: { id: { in: requestedConvIds }, userId: user.id },
      select: { id: true },
    });
    ownedConvIds = rows.map((r) => r.id);
  }

  let watchRootDir: string | null = null;
  if (channels.has("watch")) {
    let ws = await getActiveWorkspace(user.id);
    if (!ws) ws = await ensureDefaultWorkspace(user.id);
    watchRootDir = ws?.rootDir ?? null;
  }

  const encoder = new TextEncoder();
  const cleanups: Array<() => void> = [];
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  let activeConnId: string | null = null;

  const teardown = () => {
    if (closed) return;
    closed = true;
    for (const t of timers.splice(0)) clearTimeout(t);
    if (heartbeatInterval) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = null;
    }
    for (const fn of cleanups.splice(0)) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
    if (activeConnId) {
      const userConns = activeEventConnsByUser.get(user.id);
      if (userConns) {
        const idx = userConns.findIndex((c) => c.id === activeConnId);
        if (idx >= 0) userConns.splice(idx, 1);
      }
      activeConnId = null;
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      activeConnId = crypto.randomUUID();
      const conns = activeEventConnsByUser.get(user.id) ?? [];
      conns.push({ id: activeConnId });
      activeEventConnsByUser.set(user.id, conns);
      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
          );
        } catch {
          teardown();
        }
      };

      const belongsToUser = (sessionKey?: string) => {
        const key = sessionKey ?? "";
        return key === user.id || key.startsWith(`${user.id}:`);
      };

      if (channels.has("watch") && watchRootDir) {
        const unsubWatch = subscribeToFileWatch(user.id, watchRootDir, (ev: FileWatchEvent) => {
          send("watch", ev);
        });
        cleanups.push(unsubWatch);
        send("watch", { path: ".", event: "ready", timestamp: Date.now() });
      }

      if (channels.has("browser")) {
        const onChange = (payload?: { sessionKey?: string; session?: BrowserSession | null }) => {
          if (!belongsToUser(payload?.sessionKey)) return;
          const sessionKey = payload?.sessionKey ?? user.id;
          const s = payload?.session;
          if (s) {
            send("browser", {
              type: "change",
              sessionKey,
              id: s.id,
              url: s.url,
              title: s.title,
              trust: s.trust,
              seq: s.seq,
            });
          } else {
            send("browser", { type: "change", sessionKey, closed: true });
          }
        };
        const onActivity = (payload?: BrowserActivityEvent) => {
          if (!payload || !belongsToUser(payload.sessionKey)) return;
          send("browser", {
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
        const onCursor = (payload?: BrowserCursorEvent) => {
          if (!payload || !belongsToUser(payload.sessionKey)) return;
          send("browser", {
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
        const onDownload = (payload?: { sessionKey?: string; downloadsDir?: string; file?: BrowserDownloadItem }) => {
          if (!payload || !belongsToUser(payload.sessionKey) || !payload.file) return;
          send("browser", {
            type: "download",
            sessionKey: payload.sessionKey,
            ...(payload.downloadsDir || payload.file.downloadsDir
              ? { downloadsDir: payload.downloadsDir ?? payload.file.downloadsDir }
              : {}),
            file: payload.file,
          });
        };
        const onConsole = (payload?: { sessionKey?: string; entry?: unknown }) => {
          if (!payload || !belongsToUser(payload.sessionKey)) return;
          send("browser", { type: "console", sessionKey: payload.sessionKey, entry: payload.entry });
        };

        browserEvents.on("change", onChange);
        browserEvents.on("activity", onActivity);
        browserEvents.on("cursor", onCursor);
        browserEvents.on("download", onDownload);
        browserEvents.on("console", onConsole);
        cleanups.push(() => {
          browserEvents.off("change", onChange);
          browserEvents.off("activity", onActivity);
          browserEvents.off("cursor", onCursor);
          browserEvents.off("download", onDownload);
          browserEvents.off("console", onConsole);
        });
      }

      if (channels.has("subagentPermissions")) {
        const emitPermission = (sessionId: string, conversationId: string) => {
          const session = getSession(user.id, sessionId);
          if (!session?.pendingPermission || session.status !== "awaiting_permission") return;
          const age = Date.now() - session.pendingPermission.createdAt;
          if (
            typeof session.pendingPermission.ttlMs === "number" &&
            Number.isFinite(session.pendingPermission.ttlMs) &&
            age >= session.pendingPermission.ttlMs
          ) {
            return;
          }
          send("subagent_permission", {
            sessionId,
            conversationId,
            name: session.name,
            permission: session.pendingPermission,
          });
        };
        for (const session of getPendingPermissionSessions(user.id)) {
          emitPermission(session.id, session.parentConversationId);
        }
        cleanups.push(subscribeUserSubagentPermissions(user.id, emitPermission));
      }

      if (channels.has("subagents")) {
        for (const convId of ownedConvIds) {
          send("subagents_snapshot", {
            conversationId: convId,
            subagents: getSubagents(user.id, convId),
          });
          if (hasPendingWakeGrant(user.id, convId)) {
            send("subagents_wake", { conversationId: convId, delivered: true });
          }

          let updateTimer: ReturnType<typeof setTimeout> | null = null;
          let lastUpdateFlush = 0;
          const flushUpdates = () => {
            updateTimer = null;
            lastUpdateFlush = Date.now();
            send("subagents_update", {
              conversationId: convId,
              subagents: getSubagents(user.id, convId),
            });
          };
          const unsubUpdates = subscribeSubagentUpdates(user.id, convId, () => {
            if (closed || updateTimer) return;
            const elapsed = Date.now() - lastUpdateFlush;
            if (elapsed >= 100) {
              flushUpdates();
            } else {
              updateTimer = setTimeout(flushUpdates, 100 - elapsed);
              timers.push(updateTimer);
            }
          });
          cleanups.push(() => {
            if (updateTimer) {
              clearTimeout(updateTimer);
              updateTimer = null;
            }
            unsubUpdates();
          });

          const dirtyPartials = new Set<string>();
          let partialTimer: ReturnType<typeof setTimeout> | null = null;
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
                send("subagents_partial", {
                  conversationId: convId,
                  sessionId: sid,
                  partial: session.partial,
                });
              }
            }
          };
          const unsubPartials = subscribeSubagentPartials(user.id, convId, (sessionId) => {
            if (closed) return;
            dirtyPartials.add(sessionId);
            if (partialTimer) return;
            const elapsed = Date.now() - lastPartialFlush;
            if (elapsed >= 60) {
              flushPartials();
            } else {
              partialTimer = setTimeout(flushPartials, 60 - elapsed);
              timers.push(partialTimer);
            }
          });
          cleanups.push(() => {
            if (partialTimer) {
              clearTimeout(partialTimer);
              partialTimer = null;
            }
            unsubPartials();
          });

          const unsubWake = subscribeSubagentWake(user.id, convId, () => {
            send("subagents_wake", { conversationId: convId, delivered: true });
          });
          cleanups.push(unsubWake);
        }
      }

      if (channels.has("todos")) {
        for (const convId of ownedConvIds) {
          try {
            const list = await loadAgentTodosForConversation(user.id, convId);
            send("todos_snapshot", { conversationId: convId, todos: list });
          } catch (e) {
            console.warn("[events] todos snapshot failed", e instanceof Error ? e.message : e);
            send("todos_snapshot", { conversationId: convId, todos: [] });
          }
          if (closed) break;
          cleanups.push(
            subscribeTodoUpdates(user.id, convId, (todos) => {
              send("todos_update", { conversationId: convId, todos });
            }),
          );
        }
      }

      if (closed) return;

      heartbeatInterval = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(": keepalive\n\n"));
        } catch {
          teardown();
        }
      }, HEARTBEAT_MS);

      req.signal.addEventListener(
        "abort",
        () => {
          teardown();
          try {
            controller.close();
          } catch {
            /* ignore */
          }
        },
        { once: true },
      );
    },
    cancel() {
      teardown();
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
