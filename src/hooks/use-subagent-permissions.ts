"use client";

import * as React from "react";
import { toast } from "sonner";
import { useAppStore } from "@/stores/app-store";
import { parseSubagentPermissionEvent } from "@/lib/permission-prompt-events";
import { subscribeHubSubagentPermissions } from "@/lib/events-hub";
import { playSound } from "@/lib/sounds";
import { t } from "@/lib/i18n";

/**
 * Surfaces subagent tool approvals for every conversation of the user via the
 * shared `/api/events` SSE hub.
 */
export function useSubagentPermissionStream(): void {
  React.useEffect(() => {
    if (typeof EventSource === "undefined") return;
    let closed = false;

    const handle = (e: MessageEvent<string>) => {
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
      playSound("attention", {
        settings: state.soundSettings,
        dedupeKey: `perm:${event.permission.approvalId}`,
      });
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

    const unsub = subscribeHubSubagentPermissions(handle);
    return () => {
      closed = true;
      unsub();
    };
  }, []);
}
