"use client";

import * as React from "react";
import { toast } from "sonner";
import { useAppStore } from "@/stores/app-store";
import { parseSubagentPermissionEvent } from "@/lib/permission-prompt-events";
import { t } from "@/lib/i18n";

/**
 * Surfaces subagent tool approvals for every conversation of the user.
 *
 * The per-conversation subagent stream only reaches the client that has that
 * conversation open, so an approval raised by a worker running in a background
 * conversation stayed invisible until the user switched to it — while the
 * worker parked until its approval window expired. This stream is user-scoped:
 * the request is always delivered, and a request for a conversation that is
 * not on screen raises a toast that jumps to it.
 */
export function useSubagentPermissionStream(): void {
  React.useEffect(() => {
    if (typeof EventSource === "undefined") return;
    let closed = false;
    let es: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 1000;

    const handle = (e: MessageEvent) => {
      if (closed) return;
      let raw: unknown;
      try {
        raw = JSON.parse(e.data);
      } catch {
        return;
      }
      const event = parseSubagentPermissionEvent(raw);
      const conversationId = event?.conversationId;
      if (!event || !conversationId) return;

      const state = useAppStore.getState();
      const accepted = state.setPermissionPrompt(
        {
          id: event.permission.approvalId,
          conversationId,
          action: event.permission.action,
          target: event.permission.target,
          toolCallId: event.permission.toolCallId,
          toolName: event.permission.toolName,
          subagentId: event.sessionId,
          subagentName: event.name,
          createdAt: event.permission.createdAt,
          ttlMs: event.permission.ttlMs,
        },
        conversationId,
      );
      if (!accepted) return;
      if (conversationId === state.activeConversationId) return;

      const lang = state.language;
      const session =
        state.conversations.find((c) => c.id === conversationId) ||
        state.pendingConversations.find((p) => p.id === conversationId);
      const sessionTitle = session?.title
        ? `"${session.title}"`
        : t("background_session", lang);
      const ttl = event.permission.ttlMs;
      const remainingTtl =
        typeof ttl === "number" && Number.isFinite(ttl) && ttl > 0
          ? Math.max(10_000, ttl - (Date.now() - event.permission.createdAt))
          : Infinity;
      const detail = event.permission.action || event.permission.target || event.permission.toolName;
      toast(t("permission_requested", lang), {
        id: `perm-${event.permission.approvalId}`,
        description: `${sessionTitle} · ${detail}`,
        duration: remainingTtl,
        action: {
          label: t("review", lang),
          onClick: () => {
            const live = useAppStore.getState();
            const exists =
              live.conversations.some((c) => c.id === conversationId) ||
              live.pendingConversations.some((p) => p.id === conversationId);
            if (!exists) {
              toast.error(t("conversation_gone", lang));
              return;
            }
            void live.selectConversation(conversationId);
          },
        },
      });
    };

    const scheduleReconnect = () => {
      if (closed || reconnectTimer) return;
      const delay = Math.round(backoffMs * (0.8 + Math.random() * 0.4));
      backoffMs = Math.min(backoffMs * 2, 30_000);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!closed) connect();
      }, delay);
    };

    const connect = () => {
      if (closed) return;
      try {
        const source = new EventSource("/api/agents/subagents/permissions/stream");
        es = source;
        source.onopen = () => {
          backoffMs = 1000;
        };
        source.addEventListener("permission", handle);
        source.onerror = () => {
          if (closed || es !== source) return;
          source.onopen = null;
          source.onerror = null;
          source.close();
          es = null;
          scheduleReconnect();
        };
      } catch {
        scheduleReconnect();
      }
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (es) {
        es.onopen = null;
        es.onerror = null;
        es.close();
        es = null;
      }
    };
  }, []);
}
