"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  useAppStore,
  isUndoneMessage,
  isPendingConversationId,
  broadcastTabSync,
} from "@/stores/app-store";
import { apiStream, apiPost, ApiRequestError } from "@/lib/api-client";
import { toast } from "sonner";
import { t, tOr } from "@/lib/i18n";
import { sanitizeStreamingDelta } from "@/lib/sanitize-content";
import { parsePermissionPromptEvent } from "@/lib/permission-prompt-events";
import {
  LAUNCHER_TAB_ID,
  browserDockTabId,
  createDockTabForPanel,
  isComposerInputFocused,
  panelDockTabId,
  shouldAutoFocusBrowserTab,
} from "@/lib/dock-tabs";
import { probeServerRun, pollBackgroundRun, type RunReattachHandle } from "@/lib/run-reattach";
import { playSound } from "@/lib/sounds";
import type { AttachmentDTO, ChatRequest, ChatStreamEvent, MessageDTO } from "@/lib/types";

/**
 * Parse one SSE frame ("data: …" lines) into a stream event. Module-scope
 * pure function: `stream`/`regenerate` are memoized with `[]`, so any closure
 * captured here would be frozen at first render — keep this stateless.
 */
function parseFrame(raw: string): ChatStreamEvent | CompactionStreamEvent | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let payload: string;
  if (!trimmed.includes("\n")) {
    if (!trimmed.startsWith("data:")) return null;
    payload = trimmed.slice(5).trim();
  } else {
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return null;
    payload = dataLines.join("\n").trim();
  }
  if (!payload || payload === "[DONE]") return null;
  try {
    return JSON.parse(payload) as ChatStreamEvent | CompactionStreamEvent;
  } catch {
    return null;
  }
}

interface UseChatStreamActionsReturn {
  stream: (
    req: ChatRequest,
    userMessageText: string,
    opts?: {
      skipUserAppend?: boolean;
      attachments?: AttachmentDTO[];
      autoWake?: boolean;
    },
  ) => Promise<void>;
  regenerate: (conversationId: string, messageId: string) => Promise<void>;
  stop: (conversationId?: string) => void;
}

interface UseChatStreamReturn extends UseChatStreamActionsReturn {
  isStreaming: boolean;
  error: string | null;
}

const OFFICE_LIVE_SYNC_TOOLS = new Set([
  "office_inspect",
  "office_edit_docx",
  "office_edit_pptx",
  "office_edit_xlsx",
]);

function isValidOfficePath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 500;
}

/**
 * Module-level stream registry shared by EVERY useChatStream instance
 * (chat-view, composer…): stop() from one instance aborts a
 * stream started by another, and per-conversation dedupe is global.
 * Keyed by conversationId — at most one live stream per conversation.
 */
export const activeStreamControllers: Map<string, AbortController> = new Map();
const stopRefreshTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
// Background reattach polls for conversations whose SSE connection dropped
// while the server-side executor kept running (see scheduleRunReattach).
const reattachHandles: Map<string, RunReattachHandle> = new Map();
// Conversations that emitted a fatal error during the active stream turn so
// a trailing `done { final: true }` does not also chime completion.
const streamErrorConversations: Set<string> = new Set();

function cancelStopRefreshTimer(conversationId: string): void {
  const timer = stopRefreshTimers.get(conversationId);
  if (timer) {
    clearTimeout(timer);
    stopRefreshTimers.delete(conversationId);
  }
}

/**
 * Reattach to a server run whose SSE connection dropped (sleep/resume,
 * WebView2 throttling of a hidden window, network blip). The chat routes
 * deliberately do NOT abort on client disconnect, so the executor is still
 * working: keep permission/question cards recovered while it runs, and
 * reconcile the transcript + streaming state once it settles.
 */
function scheduleRunReattach(convId: string): void {
  reattachHandles.get(convId)?.stop();
  let handle: RunReattachHandle | null = null;
  const isCurrent = (): boolean => reattachHandles.get(convId) === handle;

  // Consumed-but-unanswered queued turns: mark answered when a real assistant
  // reply follows them in the refreshed transcript, otherwise restore them
  // to the pending queue so the fallback re-sender can answer them.
  const reconcileConsumedQueue = (): void => {
    const st = useAppStore.getState();
    const consumed = st.queuedConsumedByConversation[convId] ?? [];
    if (consumed.length === 0) return;
    const msgs =
      st.messagesByConversation[convId] ??
      (st.activeConversationId === convId ? st.messages : []);
    const answeredIds: string[] = [];
    for (const item of consumed) {
      const idx = msgs.findIndex((m) => m.id === item.id);
      const answered =
        idx >= 0 &&
        msgs.slice(idx + 1).some((m) => m.role === "assistant" && (m.content ?? "").trim().length > 0);
      if (answered) answeredIds.push(item.id);
    }
    if (answeredIds.length > 0) st.markQueuedAnswered(convId, answeredIds);
    st.restoreQueuedConsumed(convId);
  };

  const finalize = async (): Promise<void> => {
    reattachHandles.delete(convId);
    if (activeStreamControllers.has(convId)) return;
    const st = useAppStore.getState();
    try {
      await st.refreshCheckpoints(convId);
    } catch { /* best effort */ }
    if (!isCurrent()) return;
    // Refresh BEFORE clearing streaming: flipping streaming off first would
    // trigger ChatView's queued-fallback on a stale transcript and could
    // double-send a turn the server already answered.
    try {
      await st.refreshMessages(convId);
    } catch { /* best effort */ }
    if (!isCurrent()) return;
    reconcileConsumedQueue();
    const st2 = useAppStore.getState();
    st2.setStreaming(false, convId);
    st2.setStreamingMessageId(null, convId);
    const settledMsgs =
      st2.messagesByConversation[convId] ??
      (st2.activeConversationId === convId ? st2.messages : []);
    const lastAssistant = [...settledMsgs].reverse().find((m) => m.role === "assistant");
    if (lastAssistant && !lastAssistant.error) {
      playSound("done", {
        settings: st2.soundSettings,
        dedupeKey: `done:${convId}:${lastAssistant.id}`,
      });
    } else if (lastAssistant?.error) {
      playSound("error", {
        settings: st2.soundSettings,
        dedupeKey: `err:${convId}:${lastAssistant.id}`,
      });
    }
    // A run that settled in the background still needs its title; otherwise
    // the conversation stays "New conversation" until the next send.
    try {
      const conv =
        useAppStore.getState().conversations.find((c) => c.id === convId) ??
        useAppStore.getState().pendingConversations.find((p) => p.id === convId);
      if (
        !isPendingConversationId(convId) &&
        (!conv || !conv.title || conv.title.trim().toLowerCase() === "new conversation")
      ) {
        await useAppStore.getState().generateConversationTitle(convId);
      }
    } catch { /* best effort */ }
    if (!isCurrent()) return;
    try {
      await useAppStore.getState().refreshConversations();
    } catch { /* best effort */ }
  };
  handle = pollBackgroundRun(convId, {
    intervalMs: 5_000,
    onTick: () => {
      const st = useAppStore.getState();
      // ChatView's effect already recovers prompts for the ACTIVE conversation
      // on the same cadence — only recover here for background conversations.
      if (st.activeConversationId === convId) return;
      const prevQId = st.questionPromptsByConversation[convId]?.id;
      const prevPId = st.permissionPromptsByConversation[convId]?.id;
      void st.recoverQuestionPrompt(convId).then(() => {
        const next = useAppStore.getState();
        const nextQId = next.questionPromptsByConversation[convId]?.id;
        if (nextQId && nextQId !== prevQId) {
          playSound("attention", {
            settings: next.soundSettings,
            dedupeKey: `quest:${nextQId}`,
          });
        }
      });
      void st.recoverPermissionPrompt(convId).then(() => {
        const next = useAppStore.getState();
        const nextPId = next.permissionPromptsByConversation[convId]?.id;
        if (nextPId && nextPId !== prevPId) {
          playSound("attention", {
            settings: next.soundSettings,
            dedupeKey: `perm:${nextPId}`,
          });
        }
      });
    },
    onSettled: () => {
      void finalize();
    },
    onTimeout: () => {
      // Absolute cap hit while the server still reports running: never
      // masquerade as settled — keep streaming state, tell the user, and
      // keep polling in a fresh window.
      reattachHandles.delete(convId);
      toast.error(
        tOr(
          "agent_still_running_toast",
          "The agent is still running in the background. Keeping the connection alive…",
          useAppStore.getState().language,
        ),
      );
      if (!activeStreamControllers.has(convId)) scheduleRunReattach(convId);
    },
    onLost: () => {
      reattachHandles.delete(convId);
      void (async () => {
        const st = useAppStore.getState();
        try {
          await st.refreshMessages(convId);
        } catch { /* best effort */ }
        if (!isCurrent()) return;
        reconcileConsumedQueue();
        const st2 = useAppStore.getState();
        st2.setStreaming(false, convId);
        st2.setStreamingMessageId(null, convId);
        playSound("error", {
          settings: st2.soundSettings,
          dedupeKey: `lost:${convId}`,
        });
        toast.error(
          tOr(
            "lost_connection_toast",
            "Lost connection to the agent run. Refresh the conversation to see its result.",
            useAppStore.getState().language,
          ),
        );
      })();
    },
  });
  reattachHandles.set(convId, handle);
}

// High-performance streaming batch buffers (single-rAF throttled to 60fps
// when visible, low-rate fallback when tab is hidden). Module-level so every
// useChatStream instance shares and drains entries safely.
const HIDDEN_FLUSH_INTERVAL_MS = 250;
const pendingText = new Map<string, { id: string; text: string; convId: string }>();
const pendingThinking = new Map<string, { id: string; thinking: string; convId: string }>();
const pendingCompaction = new Map<
  string,
  { convId: string; compactionId: string; delta: string; phase?: "pruning" | "summarizing" }
>();
const pendingArgs = new Map<string, { toolCallId: string; argsDelta: string; convId: string }>();
const pendingCmd = new Map<string, { toolCallId: string; text: string; running?: boolean; convId: string }>();
const lastOfficeUiActionPathByConv = new Map<string, string>();
const handledCompactionByConv = new Map<string, { compactionId: string; summaryId?: string }>();
let flushTimer: { type: "raf" | "timeout"; id: number } | null = null;
let visibilityCleanup: (() => void) | null = null;

type CompactionStreamEvent =
  | {
      type: "compaction_start";
      compactionId: string;
      via: "command" | "auto" | "overflow";
      droppedCount?: number;
      tokensBefore?: number;
      phase?: "pruning" | "summarizing";
    }
  | {
      type: "compaction_delta";
      compactionId: string;
      content: string;
      phase?: "pruning" | "summarizing";
    }
  | {
      type: "compaction_done";
      compactionId: string;
      via: "command" | "auto" | "overflow";
      dropped?: number;
      keptTokens?: number;
      activePromptTokens?: number;
      tokensBefore?: number;
      tokensAfter?: number;
      summaryMessage?: {
        id: string;
        role?: "user";
        content: string;
        createdAt: string;
      };
      error?: string;
    };

function clearVisibilityListener(): void {
  if (visibilityCleanup) {
    visibilityCleanup();
    visibilityCleanup = null;
  }
}

function cancelFlushTimer(): void {
  if (flushTimer !== null) {
    if (flushTimer.type === "raf" && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(flushTimer.id);
    } else {
      clearTimeout(flushTimer.id);
    }
    flushTimer = null;
  }
  clearVisibilityListener();
}

function flushPending(): void {
  cancelFlushTimer();
  const store = useAppStore.getState();
  const textBatch = pendingText.size > 0 ? Array.from(pendingText.values()) : undefined;
  const thinkingBatch = pendingThinking.size > 0 ? Array.from(pendingThinking.values()) : undefined;
  const compactionBatch =
    pendingCompaction.size > 0 ? Array.from(pendingCompaction.values()) : undefined;
  if (textBatch) pendingText.clear();
  if (thinkingBatch) pendingThinking.clear();
  if (compactionBatch) pendingCompaction.clear();

  if (textBatch || thinkingBatch || compactionBatch) {
    store.flushStreamingBatch({
      text: textBatch,
      thinking: thinkingBatch,
      compaction: compactionBatch,
    });
  }
  if (pendingArgs.size > 0) {
    for (const item of pendingArgs.values()) {
      if (item.argsDelta) store.appendToolCallArgs(item.toolCallId, item.argsDelta, item.convId);
    }
    pendingArgs.clear();
  }
  if (pendingCmd.size > 0) {
    for (const item of pendingCmd.values()) {
      if (item.text) store.appendCommandOutput(item.toolCallId, item.text, item.running ?? true, item.convId);
    }
    pendingCmd.clear();
  }
}

function scheduleFlush(): void {
  if (flushTimer !== null) return;
  if (typeof document !== "undefined" && document.hidden) {
    if (!visibilityCleanup) {
      const onVisible = () => {
        clearVisibilityListener();
        flushPending();
        if (
          pendingText.size > 0 ||
          pendingThinking.size > 0 ||
          pendingCompaction.size > 0 ||
          pendingArgs.size > 0 ||
          pendingCmd.size > 0
        ) {
          scheduleFlush();
        }
      };
      document.addEventListener("visibilitychange", onVisible);
      visibilityCleanup = () => document.removeEventListener("visibilitychange", onVisible);
    }
    // Drain at a low-rate fallback interval even while hidden so unfocused
    // desktop/split panes stay live without causing a huge catchup burst on focus.
    const timeoutId = setTimeout(() => {
      flushTimer = null;
      flushPending();
    }, HIDDEN_FLUSH_INTERVAL_MS);
    flushTimer = { type: "timeout", id: timeoutId as unknown as number };
    return;
  }
  if (typeof requestAnimationFrame === "function") {
    flushTimer = {
      type: "raf",
      id: requestAnimationFrame(() => flushPending()),
    };
  } else {
    flushTimer = {
      type: "timeout",
      id: setTimeout(() => flushPending(), 16) as unknown as number,
    };
  }
}

const EMPTY_BROWSER_ACTIVITY = {
  active: false,
  source: null,
  tool: null,
  url: null,
  conversationId: null,
  sessionKey: null,
  parentConversationId: null,
} as const;

function computeBrowserAutoFocus(
  source: "agent" | "subagent",
  targetTabId: string,
): boolean {
  const st = useAppStore.getState();
  const activeTab =
    st.activeDockTabId === LAUNCHER_TAB_ID
      ? ({ id: LAUNCHER_TAB_ID, kind: "launcher", scope: "project", title: "New Tab" } as const)
      : st.openDockTabs.find((tab) => tab.id === st.activeDockTabId);
  return shouldAutoFocusBrowserTab({
    rightPanelOpen: st.rightPanelOpen,
    activeTab,
    activePanelTab: st.rightPanelTab,
    source,
    targetTabId,
    rightPanelDismissed: st.browserAutoFocusDismissed,
    userPinnedLayout: st.userPinnedChatLayout,
    composerFocused: isComposerInputFocused(),
  });
}

function clearBrowserActivityForConversation(convId: string): void {
  const store = useAppStore.getState();
  // Belt and braces: the server also emits an inactive event at run end, but
  // a lost event must not leave the panel locked forever.
  store.setBrowserScopeActive(`conv:${convId}`, false);
  const ownerConvId = store.browserActivity.conversationId;
  if (!ownerConvId || ownerConvId === convId) {
    if (store.browserActivity.active && store.browserActivity.sessionKey) {
      store.upsertBrowserDockTab({
        sessionKey: store.browserActivity.sessionKey,
        busy: false,
        conversationId: ownerConvId ?? convId,
        autoFocus: false,
      });
    }
    store.setBrowserActivity({ ...EMPTY_BROWSER_ACTIVITY });
  }
}

function stopChatStream(conversationId?: string): void {
  flushPending();
  const store = useAppStore.getState();
  store.setRateLimitRetry(null);
  if (conversationId) {
    clearBrowserActivityForConversation(conversationId);
    store.settleRunningIntegrationActivity(conversationId);
    const controller = activeStreamControllers.get(conversationId);
    if (controller) {
      controller.abort();
      activeStreamControllers.delete(conversationId);
    }
    const state = store.streamingStateByConversation[conversationId];
    if (state?.streamingMessageId) {
      store.finalizeStreamingMessage(state.streamingMessageId, conversationId);
    }
    store.clearCompaction(conversationId);
    store.setStreaming(false, conversationId);
    store.setStreamingMessageId(null, conversationId);
    if (!conversationId || conversationId === store.activeConversationId) {
      store.setStreaming(false);
      store.setStreamingMessageId(null);
    }

    apiPost("/api/workspace/command/stop", { conversationId }).catch(() => {});
    useAppStore.getState().setQuestionPrompt(null, conversationId);
    useAppStore.getState().setPermissionPrompt(null, conversationId);
    apiPost("/api/agents/chat/stop", { conversationId })
      .then(() => {
        if (!activeStreamControllers.has(conversationId)) {
          void useAppStore.getState().refreshMessages(conversationId);
        }
      })
      .catch(() => {});
    cancelStopRefreshTimer(conversationId);
    reattachHandles.get(conversationId)?.stop();
    reattachHandles.delete(conversationId);
    const timer = setTimeout(() => {
      stopRefreshTimers.delete(conversationId);
      if (!activeStreamControllers.has(conversationId)) {
        void useAppStore.getState().refreshMessages(conversationId);
      }
    }, 2500);
    stopRefreshTimers.set(conversationId, timer);
    return;
  }

  if (store.browserActivity.active && store.browserActivity.sessionKey) {
    store.upsertBrowserDockTab({
      sessionKey: store.browserActivity.sessionKey,
      busy: false,
      conversationId: store.browserActivity.conversationId ?? store.activeConversationId ?? undefined,
      autoFocus: false,
    });
  }
  for (const tab of store.openDockTabs) {
    if (tab.kind === "browser" && tab.busy) {
      store.upsertBrowserDockTab({
        sessionKey: tab.sessionKey ?? "default",
        busy: false,
        conversationId: store.activeConversationId ?? undefined,
        autoFocus: false,
      });
    }
  }
  store.setBrowserActivity({ ...EMPTY_BROWSER_ACTIVITY });
  for (const [cid, ctrl] of activeStreamControllers) {
    store.settleRunningIntegrationActivity(cid);
    ctrl.abort();
    const st = store.streamingStateByConversation[cid];
    if (st?.streamingMessageId) {
      store.finalizeStreamingMessage(st.streamingMessageId, cid);
    }
    store.clearCompaction(cid);
    store.setStreaming(false, cid);
    store.setStreamingMessageId(null, cid);

    apiPost("/api/agents/chat/stop", { conversationId: cid }).catch(() => {});
    apiPost("/api/workspace/command/stop", { conversationId: cid }).catch(() => {});
  }
  const stoppedIds = [...activeStreamControllers.keys()];
  activeStreamControllers.clear();
  for (const handle of reattachHandles.values()) handle.stop();
  reattachHandles.clear();

  const activeId = store.activeConversationId;
  if (activeId && store.isStreaming) {
    const sid = store.streamingMessageId;
    if (sid) store.finalizeStreamingMessage(sid);
    store.setStreaming(false);
    store.setStreamingMessageId(null);

    apiPost("/api/agents/chat/stop", { conversationId: activeId }).catch(() => {});
    apiPost("/api/workspace/command/stop", { conversationId: activeId }).catch(() => {});
  }
  useAppStore.getState().setQuestionPrompt(null);
  useAppStore.getState().setPermissionPrompt(null);
  if (activeId && !stoppedIds.includes(activeId)) stoppedIds.push(activeId);
  const timer = setTimeout(() => {
    stopRefreshTimers.delete("__global__");
    const st = useAppStore.getState();
    for (const cid of stoppedIds) void st.refreshMessages(cid);
  }, 2500);
  stopRefreshTimers.set("__global__", timer);
}

export function useChatStreamActions(): UseChatStreamActionsReturn {
  return useChatStreamActionsInternal();
}

function useChatStreamActionsInternal(
  onError?: (msg: string | null) => void,
): UseChatStreamActionsReturn {
  const stop = useCallback((conversationId?: string) => {
    stopChatStream(conversationId);
  }, []);
  const readStream = async (
    res: Response,
    convId: string,
    messageIdFallback: { id: string },
  ) => {
    const reader = res.body?.getReader();
    if (!reader) throw new Error("No response body");
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let pos = 0;
      while (true) {
        const lfIdx = buffer.indexOf("\n\n", pos);
        const crlfIdx = buffer.indexOf("\r\n\r\n", pos);
        let sepIdx = -1;
        let sepLen = 0;
        if (lfIdx !== -1 && (crlfIdx === -1 || lfIdx < crlfIdx)) {
          sepIdx = lfIdx;
          sepLen = 2;
        } else if (crlfIdx !== -1) {
          sepIdx = crlfIdx;
          sepLen = 4;
        }
        if (sepIdx === -1) break;
        const frame = buffer.slice(pos, sepIdx);
        pos = sepIdx + sepLen;
        const evt = parseFrame(frame);
        if (evt) dispatchEvent(evt, convId, messageIdFallback);
      }
      if (pos > 0) {
        buffer = buffer.slice(pos);
      }
    }
    const tail = buffer.trim();
    if (tail) {
      const evt = parseFrame(tail);
      if (evt) dispatchEvent(evt, convId, messageIdFallback);
    }
    flushPending();
  };

  const dispatchEvent = (
    evt: ChatStreamEvent | CompactionStreamEvent,
    convId: string,
    messageIdFallback: { id: string },
  ) => {
    if (!activeStreamControllers.has(convId) || activeStreamControllers.get(convId)?.signal.aborted) return;
    const store = useAppStore.getState();

    if (store.rateLimitRetry && evt.type !== "rate_limit_retry" && evt.type !== "stream_heartbeat") {
      store.setRateLimitRetry(null);
    }

    switch (evt.type) {
      case "start": {
        flushPending();
        lastOfficeUiActionPathByConv.delete(convId);
        handledCompactionByConv.delete(convId);
        store.setRateLimitRetry(null);
        store.setStreamingMessageId(evt.messageId, convId);
        store.appendAssistantPlaceholder(evt.messageId, convId);
        if (messageIdFallback.id && messageIdFallback.id !== evt.messageId) {
          store.clearMessageUsage(messageIdFallback.id, convId);
        }
        messageIdFallback.id = evt.messageId;
        break;
      }
      case "delta": {
        const id = messageIdFallback.id;
        const clean = sanitizeStreamingDelta(evt.content);
        if (id && clean) {
          const key = `${convId}:${id}`;
          const existing = pendingText.get(key);
          if (existing) {
            existing.text += clean;
          } else {
            pendingText.set(key, { id, text: clean, convId });
          }
          scheduleFlush();
        }
        break;
      }
      case "thinking": {
        const id = messageIdFallback.id;
        if (id && evt.content) {
          const key = `${convId}:${id}`;
          const existing = pendingThinking.get(key);
          if (existing) {
            existing.thinking += evt.content;
          } else {
            pendingThinking.set(key, { id, thinking: evt.content, convId });
          }
          scheduleFlush();
        }
        break;
      }
      case "thinking_reset": {
        flushPending();
        const id = messageIdFallback.id;
        if (id) store.resetThinking(id, convId);
        break;
      }
      case "tool_call_start": {
        flushPending();
        store.startToolCall(evt.toolCallId, evt.name, convId);
        const id = messageIdFallback.id;
        if (id) store.pushSegmentToolCall(id, evt.toolCallId, convId);
        break;
      }
      case "tool_call_args": {
        const key = `${convId}:${evt.toolCallId}`;
        const existing = pendingArgs.get(key);
        if (existing) {
          existing.argsDelta += evt.argsDelta;
        } else {
          pendingArgs.set(key, { toolCallId: evt.toolCallId, argsDelta: evt.argsDelta, convId });
        }
        // Flush synchronously instead of on the rAF timer: the executor
        // emits complete args in a single event right when the card appears
        // (one-by-one execution), so buffering until the next SSE event
        // would leave a long-running tool's card arg-less while it runs.
        flushPending();
        break;
      }
      case "tool_call_result": {
        flushPending();
        store.finishToolCall(evt.toolCallId, evt.result, evt.ok, convId);
        void store.refreshSubagents(convId);
        if (evt.ok && evt.result && typeof evt.result === "object") {
          const resultRecord = evt.result as Record<string, unknown>;
          const latestStore = useAppStore.getState();
          const msgs =
            latestStore.messagesByConversation[convId] ??
            (convId === latestStore.activeConversationId ? latestStore.messages : []);
          const toolName = msgs
            .flatMap((m) => m.liveToolCalls ?? [])
            .find((tc) => tc.id === evt.toolCallId)?.name;
          const isOfficeSyncTool =
            (typeof toolName === "string" && OFFICE_LIVE_SYNC_TOOLS.has(toolName)) ||
            (typeof resultRecord.tool === "string" && OFFICE_LIVE_SYNC_TOOLS.has(resultRecord.tool));
          const relPath = isValidOfficePath(resultRecord.officePath)
            ? resultRecord.officePath
            : isValidOfficePath(resultRecord.path)
              ? resultRecord.path
              : null;
          if (isOfficeSyncTool && relPath) {
            store.setActiveOfficePath(relPath);
            const refreshedPath = lastOfficeUiActionPathByConv.get(convId);
            if (refreshedPath === relPath || refreshedPath === "") {
              lastOfficeUiActionPathByConv.delete(convId);
            } else {
              store.triggerOfficeRefresh();
            }
            store.setRightPanelTab("office");
            store.setRightPanelOpen(true);
          }
          if (
            (resultRecord.running === true || resultRecord.status === "running") &&
            typeof resultRecord.commandId === "string" &&
            resultRecord.commandId.length > 0
          ) {
            void store.fetchBackgroundCommands();
          }
        }
        break;
      }
      case "tool_call_end": {
        flushPending();
        store.endToolCall(evt.toolCallId, convId);
        break;
      }
      case "command_output": {
        const key = `${convId}:${evt.toolCallId}`;
        const existing = pendingCmd.get(key);
        if (existing) {
          existing.text += evt.text;
          existing.running = evt.running;
        } else {
          pendingCmd.set(key, { toolCallId: evt.toolCallId, text: evt.text, running: evt.running, convId });
        }
        scheduleFlush();
        break;
      }
      case "tool_call_permission": {
        flushPending();
        const parsed = parsePermissionPromptEvent(evt);
        if (!parsed) break;
        const approvalId = parsed.approvalId;
        const accepted = store.setPermissionPrompt(
          {
            id: approvalId,
            conversationId: convId,
            action: parsed.action,
            target: parsed.target,
            toolCallId: parsed.toolCallId,
            toolName: parsed.toolName,
            createdAt: parsed.createdAt,
            ttlMs: parsed.ttlMs,
          },
          convId,
        );
        if (!accepted) break;
        playSound("attention", {
          settings: useAppStore.getState().soundSettings,
          dedupeKey: `perm:${parsed.approvalId}`,
        });

        if (convId !== store.activeConversationId) {
          const session =
            store.conversations.find((c) => c.id === convId) ||
            store.pendingConversations.find((p) => p.id === convId);
          const sessionTitle = session?.title ? `"${session.title}"` : "Background session";
          const actionDesc = parsed.action
            ? `${parsed.action}${parsed.target ? ` (${parsed.target})` : ""}`
            : parsed.toolName || "action";
          // Live read: captured `store` goes stale on mid-run language switch.
          const lang = useAppStore.getState().language;
          const remainingTtl =
            typeof parsed.ttlMs === "number" && Number.isFinite(parsed.ttlMs) && parsed.ttlMs > 0
              ? Math.max(10_000, parsed.ttlMs - (Date.now() - parsed.createdAt))
              : Infinity;

          toast(t("permission_requested", lang), {
            id: `perm-${parsed.approvalId}`,
            description: `${sessionTitle} · ${actionDesc}`,
            duration: remainingTtl,
            action: {
              label: t("review", lang),
              onClick: () => {
                void useAppStore.getState().selectConversation(convId);
              },
            },
          });
        }
        break;
      }
      case "tool_call_question": {
        flushPending();
        const questions =
          evt.questions && evt.questions.length > 0
            ? evt.questions
            : evt.question
              ? [
                  {
                    question: evt.question,
                    options: evt.options ?? [],
                    isMultiSelect: evt.isMultiSelect ?? false,
                  },
                ]
              : [];
        store.setQuestionPrompt(
          {
            id: evt.questionId,
            toolCallId: evt.toolCallId,
            conversationId: convId,
            questions,
            question: evt.question ?? questions[0]?.question,
            options: evt.options ?? questions[0]?.options ?? [],
            isMultiSelect: evt.isMultiSelect ?? questions[0]?.isMultiSelect ?? false,
            createdAt: Date.now(),
          },
          convId,
        );
        playSound("attention", {
          settings: useAppStore.getState().soundSettings,
          dedupeKey: `quest:${evt.questionId}`,
        });

        if (convId !== store.activeConversationId) {
          const session =
            store.conversations.find((c) => c.id === convId) ||
            store.pendingConversations.find((p) => p.id === convId);
          const sessionTitle = session?.title ? `"${session.title}"` : "Background session";
          const questionSummary = evt.question || questions[0]?.question || "Agent needs your input";
          // Live read: captured `store` goes stale on mid-run language switch.
          const lang = useAppStore.getState().language;

          toast(t("agent_question", lang), {
            id: `quest-${evt.questionId}`,
            description: `${sessionTitle} · ${questionSummary}`,
            duration: 30000,
            action: {
              label: t("answer", lang),
              onClick: () => {
                void useAppStore.getState().selectConversation(convId);
              },
            },
          });
        }
        break;
      }
      case "usage": {
        flushPending();
        const id = messageIdFallback.id;
        if (id) {
          store.applyUsage(
            id,
            evt.tokensIn,
            evt.tokensOut,
            evt.model,
            evt.provider,
            convId,
            evt.promptTokens,
            evt.cacheWrites,
            evt.cacheReads,
            evt.estimated,
            evt.contextWindow,
            (evt as { maxInputTokens?: number }).maxInputTokens,
          );
        }
        break;
      }
      case "compaction_start": {
        flushPending();
        handledCompactionByConv.delete(convId);
        store.startCompaction(convId, {
          compactionId: evt.compactionId,
          via: evt.via,
          phase: evt.phase,
          droppedCount: evt.droppedCount,
          tokensBefore: evt.tokensBefore,
        });
        break;
      }
      case "compaction_delta": {
        const key = `${convId}:${evt.compactionId}`;
        const existing = pendingCompaction.get(key);
        if (existing) {
          existing.delta += evt.content;
          if (evt.phase) existing.phase = evt.phase;
        } else {
          pendingCompaction.set(key, {
            convId,
            compactionId: evt.compactionId,
            delta: evt.content,
            phase: evt.phase,
          });
        }
        scheduleFlush();
        break;
      }
      case "compaction_done": {
        flushPending();
        const summaryMsg = evt.summaryMessage
          ? {
              id: evt.summaryMessage.id,
              role: evt.summaryMessage.role ?? ("user" as const),
              content: evt.summaryMessage.content,
              createdAt: evt.summaryMessage.createdAt,
            }
          : undefined;
        store.finishCompaction(convId, evt.compactionId, {
          via: evt.via,
          dropped: evt.dropped,
          keptTokens: evt.keptTokens,
          activePromptTokens: evt.activePromptTokens,
          tokensBefore: evt.tokensBefore,
          tokensAfter: evt.tokensAfter,
          summaryMessage: summaryMsg,
          error: evt.error,
        });
        handledCompactionByConv.set(convId, {
          compactionId: evt.compactionId,
          summaryId: evt.summaryMessage?.id,
        });
        if (convId === store.activeConversationId && !evt.error) {
          const dropped = evt.dropped ?? 0;
          toast.info(
            dropped > 0
              ? `Context compacted — ${dropped} older message${dropped === 1 ? "" : "s"} trimmed to fit the model window.`
              : "Context compacted to fit the model window.",
            { duration: 5000 },
          );
        }
        break;
      }
      case "context_trimmed": {
        flushPending();
        // The store's trimmed indicator is global; ignore compactions from
        // background conversations so the badge and toast only reflect the
        // conversation the user is currently viewing.
        if (convId !== store.activeConversationId) break;
        const dropped = evt.dropped ?? 0;
        store.setContextTrimmed({ dropped, keptTokens: evt.keptTokens, activePromptTokens: evt.activePromptTokens });
        if (evt.summaryMessage) {
          store.insertCompactionSummary(
            {
              id: evt.summaryMessage.id,
              role: evt.summaryMessage.role ?? "user",
              content: evt.summaryMessage.content,
              createdAt: evt.summaryMessage.createdAt,
            },
            convId,
          );
        }
        // Avoid double-toasting if `compaction_done` already notified for this cycle.
        const handled = handledCompactionByConv.get(convId);
        const alreadyToasted =
          handled !== undefined &&
          (!evt.summaryMessage?.id || !handled.summaryId || handled.summaryId === evt.summaryMessage.id);
        if (alreadyToasted) {
          handledCompactionByConv.delete(convId);
          break;
        }
        // The user-initiated /compact command already renders an inline
        // confirmation message — only toast on the automatic compaction paths.
        if (evt.via !== "command") {
          toast.info(
            dropped > 0
              ? `Context compacted — ${dropped} older message${dropped === 1 ? "" : "s"} trimmed to fit the model window.`
              : "Context compacted to fit the model window.",
            { duration: 5000 },
          );
        }
        break;
      }
      case "queued_consumed": {
        // The model is reading these queued turns in the current call —
        // clear their queued marks now, but keep them restorable until a
        // finished answer confirms them (consumed ≠ answered).
        if (evt.ids && evt.ids.length > 0) {
          store.markQueuedConsumed(convId, evt.ids);
        }
        break;
      }
      case "done": {
        flushPending();
        store.setRateLimitRetry(null);
        store.finalizeStreamingMessage(evt.messageId || messageIdFallback.id, convId);
        if (!evt.final) {
          store.clearMessageUsage(evt.messageId || messageIdFallback.id, convId);
        }
        void store.refreshSubagents(convId);
        // Queued turns this run answered — ChatView's fallback re-sender
        // consumes these to drop its pending markers.
        if (evt.queuedAnsweredIds && evt.queuedAnsweredIds.length > 0) {
          store.markQueuedAnswered(convId, evt.queuedAnsweredIds);
        }
        // Only the FINAL done performs the end-of-run reconciliation. The
        // mid-run dones emitted by queue rotations must stay minimal: a
        // refresh there would race the next answer's stream and overwrite
        // its streamed content with the still-empty stub row, and resetting
        // the browser-active indicator / pre-turn checkpoint mid-run would
        // clear live state while the run is still answering queued turns.
        if (evt.final) {
          clearBrowserActivityForConversation(convId);
          store.settleRunningIntegrationActivity(convId);
          store.setPreTurnCheckpoint(evt.preTurnCheckpointId ?? null);
          const finishedId = evt.messageId || messageIdFallback.id;
          if (!streamErrorConversations.has(convId)) {
            playSound("done", {
              settings: useAppStore.getState().soundSettings,
              dedupeKey: `done:${convId}:${finishedId}`,
            });
          }
          // A run can only finish after its pending question resolved
          // (answered, timed out, or cancelled) — drop any stale card.
          const qState = useAppStore.getState();
          if (qState.questionPromptsByConversation[convId] || qState.questionPrompt?.conversationId === convId) {
            qState.setQuestionPrompt(null, convId);
          }
          // Reconcile the transcript now that streaming finished: pulls in
          // queue-injected subagent report rows delivered at iteration
          // boundaries / run teardown — never mid-stream.
          void store.refreshMessages(convId);
          const latestBg = useAppStore.getState();
          const convMsgs =
            latestBg.messagesByConversation[convId] ??
            (convId === latestBg.activeConversationId ? latestBg.messages : []);
          const hasRunningBgTool =
            latestBg.backgroundCommands.running.length > 0 ||
            convMsgs.some((m) =>
              m.liveToolCalls?.some(
                (tc) =>
                  tc.status === "running" ||
                  (tc.result !== undefined &&
                    typeof tc.result === "object" &&
                    tc.result !== null &&
                    ((tc.result as { running?: boolean }).running === true ||
                      (tc.result as { status?: string }).status === "running")),
              ),
            );
          if (hasRunningBgTool) {
            void store.fetchBackgroundCommands();
          }
        }
        break;
      }
      case "subagent_report": {
        flushPending();
        // Drop reports for undone messages: a report queued before an undo
        // but delivered after would resurrect deleted content as a new bubble.
        if (isUndoneMessage(convId, evt.messageId)) {
          break;
        }
        store.appendUserMessage(
          {
            id: evt.messageId,
            role: "user",
            content: evt.content,
            createdAt: evt.createdAt || new Date().toISOString(),
          },
          convId,
        );
        void store.refreshSubagents(convId);
        break;
      }
      case "stream_heartbeat": {
        break;
      }
      case "ui_action": {
        if (evt.action === "switch_panel") {
          const allowedPanels = new Set([
            "files",
            "artifacts",
            "outline",
            "mcp",
            "plugins",
            "skills",
            "terminal",
            "browser",
            "office",
            "subagents",
            "git",
            "problems",
          ]);
          if (typeof evt.panel === "string" && allowedPanels.has(evt.panel)) {
            if (evt.panel === "browser") {
              const effectiveSessionKey = evt.sessionKey ?? `conv:${convId}`;
              const targetTabId = browserDockTabId(effectiveSessionKey);
              const autoFocus = computeBrowserAutoFocus("agent", targetTabId);
              store.upsertBrowserDockTab({
                sessionKey: effectiveSessionKey,
                conversationId: convId,
                actorSource: "agent",
                busy: true,
                autoFocus,
              });
              store.setBrowserActivity({
                active: true,
                source: "agent",
                conversationId: convId,
                sessionKey: effectiveSessionKey,
              });
            } else {
              store.setRightPanelTab(evt.panel as never);
              store.setRightPanelOpen(true);
              if (evt.panel === "office") {
                if (isValidOfficePath(evt.officePath)) {
                  store.setActiveOfficePath(evt.officePath);
                  lastOfficeUiActionPathByConv.set(convId, evt.officePath);
                } else {
                  lastOfficeUiActionPathByConv.set(convId, "");
                }
                store.triggerOfficeRefresh();
              }
            }
          }
        } else if (evt.action === "sync_selection") {
          // A `/model` slash command changed the conversation's provider/model
          // server-side. Refresh the conversation list, then sync the active
          // selection so the status-bar indicator + model selector match.
          void store.refreshConversations().then(() => store.syncSelectionFromActive());
        } else if (evt.action === "refresh_integrations") {
          const target = evt.target ?? "all";
          if (target === "all" || target === "mcp") void store.refreshMcpServers();
          if (target === "all" || target === "plugins") void store.refreshPlugins();
          if (target === "all" || target === "skills") void store.refreshSkills();
          broadcastTabSync("refresh_integrations");
        }
        break;
      }
      case "browser_activity": {
        const targetConvId = evt.conversationId ?? convId;
        const effectiveSessionKey = evt.scopeKey ?? evt.sessionKey ?? `conv:${targetConvId}`;
        if (evt.active) {
          const actorSource = evt.source ?? "agent";
          const targetTabId = browserDockTabId(effectiveSessionKey);
          const autoFocus = computeBrowserAutoFocus(actorSource, targetTabId);
          store.setBrowserActivity({
            active: true,
            source: actorSource,
            tool: evt.tool ?? null,
            url: evt.url ?? null,
            conversationId: targetConvId,
            sessionKey: effectiveSessionKey,
          });
          store.upsertBrowserDockTab({
            sessionKey: effectiveSessionKey,
            url: evt.url ?? undefined,
            busy: true,
            actorSource,
            conversationId: targetConvId,
            autoFocus,
          });
        } else {
          store.upsertBrowserDockTab({
            sessionKey: effectiveSessionKey,
            url: evt.url ?? undefined,
            busy: false,
            conversationId: targetConvId,
            autoFocus: false,
          });
          clearBrowserActivityForConversation(targetConvId);
        }
        break;
      }
      case "integration_activity": {
        const targetConvId = evt.conversationId ?? convId;
        const status =
          evt.phase === "start" ? "running" : evt.phase === "error" ? "error" : "done";
        store.recordIntegrationActivity({
          id: evt.toolCallId,
          kind: evt.kind,
          name: evt.name,
          tool: evt.tool,
          status,
          args: evt.args,
          result: evt.result,
          error: evt.error,
          durationMs: evt.durationMs,
          conversationId: targetConvId,
          source: evt.source ?? "agent",
          startedAt: evt.timestamp,
          finishedAt: status === "running" ? undefined : evt.timestamp,
        });
        const panelTarget = evt.kind === "mcp" ? "mcp" : "plugins";
        const latest = useAppStore.getState();
        const stillRunning = latest.integrationActivity.some(
          (item) => item.kind === evt.kind && item.status === "running",
        );
        if (evt.phase === "start") {
          const activeTab =
            latest.activeDockTabId === LAUNCHER_TAB_ID
              ? ({ id: LAUNCHER_TAB_ID, kind: "launcher", scope: "project", title: "New Tab" } as const)
              : latest.openDockTabs.find((tab) => tab.id === latest.activeDockTabId);
          const autoFocus = shouldAutoFocusBrowserTab({
            rightPanelOpen: latest.rightPanelOpen,
            activeTab,
            activePanelTab: latest.rightPanelTab,
            source: evt.source === "subagent" ? "subagent" : "agent",
            targetTabId: panelDockTabId(panelTarget),
            rightPanelDismissed: latest.browserAutoFocusDismissed,
            userPinnedLayout: latest.userPinnedChatLayout,
            composerFocused: isComposerInputFocused(),
          });
          latest.openDockTab(
            {
              ...createDockTabForPanel(panelTarget),
              busy: true,
            },
            { focus: autoFocus, openPanel: autoFocus },
          );
        } else {
          latest.setPanelDockTabBusy(panelTarget, stillRunning);
        }
        break;
      }
      case "background_command_update": {
        const lastColon = evt.commandId.lastIndexOf(":");
        const cleanExecId = lastColon >= 0 ? evt.commandId.slice(lastColon + 1) : evt.commandId;
        store.reconcileBackgroundCommandUpdate({
          commandId: evt.commandId,
          execId: cleanExecId,
          conversationId: evt.conversationId,
          command: evt.command,
          startedAt: 0,
          elapsedMs: 0,
          status: evt.status,
          exitCode: evt.exitCode ?? null,
          completedAt: Date.now(),
          stdoutTail: evt.stdout,
          stderrTail: evt.stderr,
        });
        break;
      }
      case "rate_limit_retry": {
        flushPending();
        store.setRateLimitRetry({
          retryAfterMs: evt.retryAfterMs,
          attempt: evt.attempt,
          maxAttempts: evt.maxAttempts,
          conversationId: evt.conversationId,
          startedAt: Date.now(),
        });
        break;
      }
      case "error": {
        flushPending();
        // Consumed-but-unanswered queued turns go back to pending so the
        // fallback re-sender can answer them in a fresh run.
        store.restoreQueuedConsumed(convId);
        store.clearCompaction(convId);
        store.setRateLimitRetry(null);
        clearBrowserActivityForConversation(convId);
        store.settleRunningIntegrationActivity(convId);
        // Fatal error paths cancel pending questions server-side — drop the card.
        const qState = useAppStore.getState();
        if (qState.questionPromptsByConversation[convId] || qState.questionPrompt?.conversationId === convId) {
          qState.setQuestionPrompt(null, convId);
        }
        const id = messageIdFallback.id;
        streamErrorConversations.add(convId);
        if (id) store.appendAssistantError(id, evt.message, convId);
        playSound("error", {
          settings: useAppStore.getState().soundSettings,
          dedupeKey: `err:${convId}:${id}:${evt.message.slice(0, 48)}`,
        });
        onErrorRef.current?.(evt.message);
        toast.error(`Agent error: ${evt.message}`);
        break;
      }
      default: {
        // Unknown future event types must be visible, never silently dropped.
        const unknownType = (evt as { type?: unknown }).type;
        if (typeof unknownType === "string") {
          console.warn("[stream] unknown event type:", unknownType);
        }
        break;
      }
    }
  };

  const onErrorRef = useRef(onError);
  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  const stream = useCallback(async (
    req: ChatRequest,
    userMessageText: string,
    opts?: { skipUserAppend?: boolean; attachments?: AttachmentDTO[]; autoWake?: boolean },
  ) => {
    const convId = req.conversationId;
    if (!convId) return;
    // Allow parallel streams for different conversations. An autoWake that
    // hits a stale controller is NOT swallowed: the wake grant was already
    // issued server-side, so a silent return would strand the synthesis.
    // Abort the stale controller and proceed — the new run replaces it.
    if (activeStreamControllers.has(convId)) {
      if (!opts?.autoWake) return;
      const stale = activeStreamControllers.get(convId);
      stale?.abort();
      activeStreamControllers.delete(convId);
    }
    cancelStopRefreshTimer(convId);
    reattachHandles.get(convId)?.stop();
    reattachHandles.delete(convId);

    const store = useAppStore.getState();
    onErrorRef.current?.(null);
    store.setStreamError(null);
    store.setStreaming(true, convId);
    // Clear context-trimmed indicator from any previous run so it doesn't
    // persist when switching models (e.g. a 128k model trimmed, then user
    // switches to an unknown-context model that skips trimming).
    store.setContextTrimmed(null);

    const fallback = { id: crypto.randomUUID() };
    if (opts?.autoWake) {
      req.autoWake = true;
    }
    if (!opts?.skipUserAppend) {
      const userMsgId = crypto.randomUUID();
      const userMsg: MessageDTO = {
        id: userMsgId,
        role: "user",
        content: userMessageText,
        createdAt: new Date().toISOString(),
        ...(opts?.attachments && opts.attachments.length > 0 ? { attachments: opts.attachments } : {}),
      };
      store.appendUserMessage(userMsg, convId);
      req.messageId = userMsgId;
    }

    const controller = new AbortController();
    activeStreamControllers.set(convId, controller);
    streamErrorConversations.delete(convId);

    // UI language rides along for response-language detection fallback —
    // the message text itself decides first (see detectPromptLanguage).
    if (!req.uiLanguage) {
      req.uiLanguage = store.language;
    }

    let streamCompleted = false;
    let rateLimited = false;
    // True when the SSE socket dropped but the server run is still alive and
    // a background reattach poll took over reconciliation.
    let reattached = false;

    // Populate capabilities once (needed by executor to describe runtime).
    if (!req.capabilities) {
      const caps: string[] = [];
      if (typeof window !== "undefined") {
        const isStandalone = window.matchMedia("(display-mode: standalone)").matches ||
          (window.navigator as unknown as Record<string, unknown>).standalone === true;
        caps.push(isStandalone ? "pwa_standalone" : "browser_tab");
        caps.push("web_platform");
        caps.push("app_url: " + window.location.origin);
        if ("serviceWorker" in navigator) caps.push("service_worker");
        if ("serial" in navigator) caps.push("web_serial");
        if ("usb" in navigator) caps.push("web_usb");
      }
      req.capabilities = caps;
    }
    try {
      const res = await apiStream("/api/agents/chat", req, controller.signal);
      await readStream(res, convId, fallback);
    } catch (e) {
      flushPending();
      clearBrowserActivityForConversation(convId);
      const st = useAppStore.getState();
      if (controller.signal.aborted) {
        streamCompleted = true;
        const id = fallback.id;
        if (id) st.finalizeStreamingMessage(id, convId);
        // Only clear shared streaming state if this controller is still the
        // registered one — a newer run may already have replaced it, and the
        // old run's cleanup must not clobber the new run's flags.
        if (activeStreamControllers.get(convId) === controller) {
          st.setRateLimitRetry(null);
          // The abort may have come from an unmount/remount cleanup rather
          // than stop() (which clears streaming itself) — end the streaming
          // state here so the composer can't stay stuck on Stop.
          st.setStreaming(false, convId);
          st.setStreamingMessageId(null, convId);
        }
        return;
      }
      const msg = e instanceof Error ? e.message : "Stream failed";
      // HTTP 429 from the chat endpoint (not a provider retry — those arrive
      // as SSE rate_limit_retry events): surface the retry banner instead of
      // appending a hard assistant error, so the user knows the request was
      // throttled and when to retry.
      if (e instanceof ApiRequestError && (e.code === "RATE_LIMITED" || e.status === 429)) {
        const retryAfterMs =
          e.details && typeof e.details === "object" && "retryAfterMs" in e.details
            ? ((e.details as { retryAfterMs?: number }).retryAfterMs ?? 60_000)
            : 60_000;
        st.setRateLimitRetry({
          retryAfterMs,
          attempt: 1,
          maxAttempts: 1,
          conversationId: convId,
          startedAt: Date.now(),
        });
        rateLimited = true;
        streamErrorConversations.add(convId);
        playSound("error", {
          settings: useAppStore.getState().soundSettings,
          dedupeKey: `rl:${convId}:${fallback.id}`,
        });
        onErrorRef.current?.(msg);
        toast.error(`Rate limit exceeded — retry in ${Math.ceil(retryAfterMs / 1000)}s`);
      } else {
        // The SSE connection itself dropped — check whether the server-side
        // executor is still running before declaring failure. Sleep/resume,
        // window throttling, and network blips kill the socket but NOT the
        // run (chat routes never abort on client disconnect).
        const serverState = await probeServerRun(convId);
        // User pressed Stop during the probe: the server may still report
        // running (stop not yet processed) — never resurrect a poll/prompts.
        if (serverState === "running" && !controller.signal.aborted) {
          reattached = true;
          scheduleRunReattach(convId);
        } else if (!controller.signal.aborted) {
          const id = fallback.id;
          streamErrorConversations.add(convId);
          if (id) st.appendAssistantError(id, msg, convId);
          playSound("error", {
            settings: useAppStore.getState().soundSettings,
            dedupeKey: `err:${convId}:${id}:${msg.slice(0, 48)}`,
          });
          onErrorRef.current?.(msg);
          toast.error(`Agent error: ${msg}`);
          st.setRateLimitRetry(null);
        }
      }
    } finally {
      const isCurrentController = activeStreamControllers.get(convId) === controller;
      if (isCurrentController) {
        activeStreamControllers.delete(convId);
        streamErrorConversations.delete(convId);
      }
      clearBrowserActivityForConversation(convId);
      const st = useAppStore.getState();
      if (!reattached) {
        st.settleRunningIntegrationActivity(convId);
      }
      if (isCurrentController) st.clearCompaction(convId);
      if (!streamCompleted) {
        const id = fallback.id;
        if (id) st.finalizeStreamingMessage(id, convId);
      }
    }

    if (reattached) {
      // The server run is still executing under a background reattach poll:
      // keep the streaming indicator up (the run settles via onSettled) and
      // only clear the live-message pointer so the recovery effect can run.
      useAppStore.getState().setStreamingMessageId(null, convId);
      return;
    }

    // Refresh checkpoints BEFORE setting streaming=false so the undo
    // button's checkpoint check has up-to-date data when it becomes enabled.
    try {
      const st = useAppStore.getState();
      await st.refreshCheckpoints(convId);
    } catch (e) { console.warn("[HermOS] post-stream checkpoint refresh failed:", e); }

    try {
      useAppStore.getState().setStreaming(false, convId);
    } catch (e) { console.warn("[HermOS] post-stream state reset failed:", e); }
    const finalSt = useAppStore.getState();
    finalSt.setStreamingMessageId(null, convId);
    if (!rateLimited) finalSt.setRateLimitRetry(null);

    // Title the conversation that just finished — not just the active one.
    // The old code only titled the active conversation, so parallel runs
    // in background sessions kept "New conversation" forever.
    try {
      const st = useAppStore.getState();
      const conv =
        st.conversations.find((c) => c.id === convId) ??
        st.pendingConversations.find((p) => p.id === convId);
      if (
        !isPendingConversationId(convId) &&
        (!conv || !conv.title || conv.title.trim().toLowerCase() === "new conversation")
      ) {
        await finalSt.generateConversationTitle(convId);
      }
    } catch (e) { console.warn("[HermOS] post-stream title generation failed:", e); }

    try {
      await finalSt.refreshConversations();
    } catch (e) { console.warn("[HermOS] post-stream conversation refresh failed:", e); }
  }, []);

  const regenerate = useCallback(
    async (conversationId: string, messageId: string): Promise<void> => {
      if (activeStreamControllers.has(conversationId)) return;
      cancelStopRefreshTimer(conversationId);
      reattachHandles.get(conversationId)?.stop();
      reattachHandles.delete(conversationId);
      onErrorRef.current?.(null);
      const store = useAppStore.getState();
      store.setStreamError(null);
      store.setStreaming(true, conversationId);
      store.setContextTrimmed(null);

      const controller = new AbortController();
      activeStreamControllers.set(conversationId, controller);
      streamErrorConversations.delete(conversationId);

      const fallback = { id: crypto.randomUUID() };
      let rateLimited = false;
      let reattached = false;

      try {
        const tl = store.thinkingLevel;
        const res = await apiStream(
          `/api/conversations/${encodeURIComponent(conversationId)}/regenerate`,
          {
            messageId,
            ...(tl ? { thinkingLevel: tl } : {}),
            ...(store.language ? { uiLanguage: store.language } : {}),
            contextConfig: store.contextConfig,
          },
          controller.signal,
        );
        await readStream(res, conversationId, fallback);
      } catch (e) {
        flushPending();
        if (controller.signal.aborted) return;
        const msg = e instanceof ApiRequestError ? e.message : "Regenerate failed";
        const st = useAppStore.getState();
        if (e instanceof ApiRequestError && (e.code === "RATE_LIMITED" || e.status === 429)) {
          const retryAfterMs =
            e.details && typeof e.details === "object" && "retryAfterMs" in e.details
              ? ((e.details as { retryAfterMs?: number }).retryAfterMs ?? 60_000)
              : 60_000;
          st.setRateLimitRetry({
            retryAfterMs,
            attempt: 1,
            maxAttempts: 1,
            conversationId,
            startedAt: Date.now(),
          });
          rateLimited = true;
          streamErrorConversations.add(conversationId);
          playSound("error", {
            settings: useAppStore.getState().soundSettings,
            dedupeKey: `rl:${conversationId}:${fallback.id}`,
          });
          onErrorRef.current?.(msg);
          toast.error(`Rate limit exceeded — retry in ${Math.ceil(retryAfterMs / 1000)}s`);
        } else {
          const serverState = await probeServerRun(conversationId);
          if (serverState === "running" && !controller.signal.aborted) {
            reattached = true;
            scheduleRunReattach(conversationId);
          } else if (!controller.signal.aborted) {
            streamErrorConversations.add(conversationId);
            playSound("error", {
              settings: useAppStore.getState().soundSettings,
              dedupeKey: `err:${conversationId}:${fallback.id}:${msg.slice(0, 48)}`,
            });
            onErrorRef.current?.(msg);
            toast.error(msg);
          }
        }
      } finally {
        const isCurrentController = activeStreamControllers.get(conversationId) === controller;
        if (isCurrentController) {
          activeStreamControllers.delete(conversationId);
          streamErrorConversations.delete(conversationId);
        }
        clearBrowserActivityForConversation(conversationId);
        const st = useAppStore.getState();
        const id = fallback.id;
        if (id) st.finalizeStreamingMessage(id, conversationId);
        if (isCurrentController) {
          if (!reattached) st.setStreaming(false, conversationId);
          st.setStreamingMessageId(null, conversationId);
        }
        if (!rateLimited && isCurrentController) st.setRateLimitRetry(null);
        try { await st.refreshConversations(); } catch { /* ignore */ }
      }
    },
    [],
  );

  useEffect(() => {
    return () => {
      // The controller/buffer registries are MODULE-level and shared across
      // instances — an unmount here must NOT abort streams owned by other
      // mounted consumers. Drain buffered frames into the store first.
      flushPending();
      // Only cancel the shared timer if no other stream has pending data.
      // If buffers refilled between flushPending() and this check (another
      // stream wrote in the same microtask), leave the timer alive so their
      // data gets flushed on schedule.
      const hasRemainingData =
        pendingText.size > 0 ||
        pendingThinking.size > 0 ||
        pendingCompaction.size > 0 ||
        pendingArgs.size > 0 ||
        pendingCmd.size > 0;
      if (!hasRemainingData) {
        cancelFlushTimer();
      }
    };
  }, []);

  return { stream, regenerate, stop };
}

export function useChatStream(): UseChatStreamReturn {
  const [error, setError] = useState<string | null>(null);
  const isStreaming = useAppStore((s) => s.isStreaming);
  const actions = useChatStreamActionsInternal(setError);
  return { ...actions, isStreaming, error };
}
