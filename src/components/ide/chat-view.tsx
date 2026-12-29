"use client";

import * as React from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Undo2, GitBranch, Copy, Check, Loader2, Layers, ChevronDown, ChevronUp, Pencil, Clock, X, ArrowDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MessageRenderer, cleanUserMessageContent, MarkdownContent } from "@/components/ide/message-renderer";
import { isCompactionMarker, extractCompactionSummary } from "@/lib/ai/context";
import { isInternalAgentMessage } from "@/lib/ai/internal-messages";
import { Composer } from "@/components/ide/composer";
import { EmptyState } from "@/components/ide/empty-state";
import { useAppStore, isPendingConversationId, hasRealAssistantResponseAfter } from "@/stores/app-store";
import { useChatStreamActions } from "@/hooks/use-chat-stream";
import { isTauri } from "@/lib/tauri";
import {
  formatElementCommentForAgent,
  type BrowserElementComment,
} from "@/lib/browser-picker";
import { probeServerRun } from "@/lib/run-reattach";
import { subscribeSubagentStream } from "@/lib/subagent-stream-client";
import { apiPost, apiDelete, ApiRequestError } from "@/lib/api-client";
import { ConfirmUndoDialog, type UndoConfirmState } from "@/components/ide/confirm-undo-dialog";
import type { UndoPreview } from "@/lib/undo-plan";
import { toast } from "sonner";
import { useTranslation } from "@/hooks/use-translation";
import { tOr } from "@/lib/i18n";
import type { AttachmentDTO, AgentMode, ProviderId } from "@/lib/types";
import type { UIMessage } from "@/stores/app-store";
import { cn } from "@/lib/utils";
import { conversationWidthClass } from "@/lib/color-theme";

const userDotCache = new WeakMap<UIMessage, { isDot: boolean; preview: string }>();

function resolveUserDot(m: UIMessage): { isDot: boolean; preview: string } {
  const cached = userDotCache.get(m);
  if (cached) return cached;
  if (parseSubagentResult(m.content ?? "")) {
    const entry = { isDot: false, preview: "" };
    userDotCache.set(m, entry);
    return entry;
  }
  const oneLine = cleanUserMessageContent(m.content).trim().replace(/\s+/g, " ");
  const entry = {
    isDot: true,
    preview: oneLine.length > 120 ? `${oneLine.slice(0, 120)}…` : oneLine,
  };
  userDotCache.set(m, entry);
  return entry;
}

export const ChatView = React.memo(function ChatView() {
  const messages = useAppStore((s) => s.messages);
  const visibleMessages = React.useMemo(
    () =>
      messages.filter(
        (m) => !(m.role === "user" && isInternalAgentMessage(m.content)),
      ),
    [messages],
  );
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const conversationWidth = useAppStore((s) => s.conversationWidth);
  const composerMode = useAppStore((s) => s.composerMode);
  const selectedProvider = useAppStore((s) => s.selectedProvider);
  const selectedModel = useAppStore((s) => s.selectedModel);
  const systemPrompt = useAppStore((s) => s.systemPrompt);
  const mcpServers = useAppStore((s) => s.mcpServers);
  const setComposerDraft = useAppStore((s) => s.setComposerDraft);
  const createConversation = useAppStore((s) => s.createConversation);
  const ensureRealConversation = useAppStore((s) => s.ensureRealConversation);
  const { t } = useTranslation();

  const { stream, stop } = useChatStreamActions();

  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const listRef = React.useRef<HTMLDivElement | null>(null);
  const stickRef = React.useRef(true);

  const virtualizer = useVirtualizer({
    count: visibleMessages.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 200,
    overscan: 6,
    getItemKey: (index) => visibleMessages[index]?.id ?? index,
    useFlushSync: false,
    useAnimationFrameWithResizeObserver: true,
  });

  const saveScrollPosition = useAppStore((s) => s.saveScrollPosition);

  // Message navigator rail (ChatGPT-style): one dot per user message on the
  // chat's edge; hover previews the message, click jumps to it. Display-only
  // sampling past MAX_DOTS — no data is dropped, the list itself is intact.
  // Per-message previews are WeakMap-cached and the array identity is kept
  // stable across assistant streaming frames so the rail never re-renders per token.
  const MAX_NAV_DOTS = 40;
  const prevUserDotsRef = React.useRef<Array<{ id: string; index: number; preview: string }>>([]);
  const userDots = React.useMemo(() => {
    const dots: Array<{ id: string; index: number; preview: string }> = [];
    for (let index = 0; index < visibleMessages.length; index++) {
      const m = visibleMessages[index];
      if (m.role !== "user") continue;
      const entry = resolveUserDot(m);
      if (!entry.isDot) continue;
      dots.push({ id: m.id, index, preview: entry.preview });
    }
    let next: Array<{ id: string; index: number; preview: string }>;
    if (dots.length <= MAX_NAV_DOTS) {
      next = dots;
    } else {
      next = [];
      const step = dots.length / MAX_NAV_DOTS;
      for (let i = 0; i < MAX_NAV_DOTS; i++) next.push(dots[Math.floor(i * step)]);
    }
    const prev = prevUserDotsRef.current;
    if (
      prev.length === next.length &&
      prev.every(
        (p, i) =>
          p.id === next[i].id &&
          p.index === next[i].index &&
          p.preview === next[i].preview,
      )
    ) {
      return prev;
    }
    prevUserDotsRef.current = next;
    return next;
  }, [visibleMessages]);

  const [railScrollable, setRailScrollable] = React.useState(false);
  const [showJumpBottom, setShowJumpBottom] = React.useState(false);
  const measureRailScrollable = React.useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (typeof document !== "undefined" && document.body.hasAttribute("data-resizing")) {
      return;
    }
    setRailScrollable((prev) => {
      const next = el.scrollHeight > el.clientHeight + 80;
      return prev === next ? prev : next;
    });
    setShowJumpBottom((prev) => {
      const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      const next = distFromBottom > 180;
      return prev === next ? prev : next;
    });
  }, []);

  const visibleCountRef = React.useRef(visibleMessages.length);
  visibleCountRef.current = visibleMessages.length;
  const scrollRafId = React.useRef<number | null>(null);
  const lastScrollSave = React.useRef(0);

  const scheduleScrollToBottom = React.useCallback(() => {
    if (!stickRef.current) return;
    if (scrollRafId.current !== null) return;
    scrollRafId.current = requestAnimationFrame(() => {
      scrollRafId.current = null;
      measureRailScrollable();
      const count = visibleCountRef.current;
      if (stickRef.current && count > 0) {
        virtualizer.scrollToIndex(count - 1, { align: "end" });
      }
    });
  }, [virtualizer, measureRailScrollable]);

  React.useEffect(() => {
    return () => {
      if (scrollRafId.current !== null) {
        cancelAnimationFrame(scrollRafId.current);
        scrollRafId.current = null;
      }
    };
  }, []);

  React.useEffect(() => {
    const rafId = requestAnimationFrame(() => measureRailScrollable());
    return () => cancelAnimationFrame(rafId);
  }, [visibleMessages.length, activeConversationId, measureRailScrollable]);

  // Content streams without changing message count — observe both viewport
  // and inner list container so rail overflow and stick-to-bottom stay synced
  // inside rAF without forcing synchronous layout on every token.
  React.useEffect(() => {
    const el = scrollRef.current;
    const listEl = listRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (typeof document !== "undefined" && document.body.hasAttribute("data-resizing")) {
        return;
      }
      if (stickRef.current) {
        scheduleScrollToBottom();
      } else if (scrollRafId.current === null) {
        scrollRafId.current = requestAnimationFrame(() => {
          scrollRafId.current = null;
          measureRailScrollable();
        });
      }
    });
    ro.observe(el);
    if (listEl) ro.observe(listEl);
    return () => {
      ro.disconnect();
    };
  }, [measureRailScrollable, scheduleScrollToBottom, visibleMessages.length]);

  React.useEffect(() => {
    const handlePointerUp = () => {
      requestAnimationFrame(() => measureRailScrollable());
    };
    window.addEventListener("pointerup", handlePointerUp, { passive: true });
    return () => window.removeEventListener("pointerup", handlePointerUp);
  }, [measureRailScrollable]);

  const jumpToMessage = React.useCallback(
    (index: number) => {
      // Manual jump wins over auto-follow so the view stays where it lands.
      stickRef.current = false;
      virtualizer.scrollToIndex(index, { align: "start" });
    },
    [virtualizer],
  );
  const showRail = userDots.length >= 2 && railScrollable;

  // Auto-scroll when messages change (if user is at bottom), coalesced into
  // a single requestAnimationFrame without cancelling in-flight scroll rAFs.
  React.useEffect(() => {
    scheduleScrollToBottom();
  }, [visibleMessages, scheduleScrollToBottom]);

  // Restore the saved scroll offset once per conversation switch, waiting
  // until uncached messages actually hydrate (`visibleMessages.length > 0`).
  const lastRestoredConvRef = React.useRef<string | null>(null);
  // Reset on every conversation switch: the ref must not carry the previous
  // conversation's id across an intermediate EMPTY conversation (new/pending),
  // or returning to the earlier one would skip its scroll restore.
  React.useEffect(() => {
    lastRestoredConvRef.current = null;
  }, [activeConversationId]);
  React.useEffect(() => {
    const vl = virtualizer;
    if (!activeConversationId || visibleMessages.length === 0) return;
    if (lastRestoredConvRef.current === activeConversationId) return;
    lastRestoredConvRef.current = activeConversationId;

    const isStreamingNow = useAppStore.getState().streamingStateByConversation[activeConversationId]?.isStreaming;
    const saved = useAppStore.getState().scrollPositions[activeConversationId];
    if (isStreamingNow) {
      stickRef.current = true;
      requestAnimationFrame(() => {
        if (visibleMessages.length > 0) {
          vl.scrollToIndex(visibleMessages.length - 1, { align: "end" });
        }
      });
    } else if (saved !== undefined) {
      stickRef.current = false;
      requestAnimationFrame(() => {
        const total = vl.getTotalSize();
        const target = total > 0 ? Math.min(saved, Math.max(0, total - (scrollRef.current?.clientHeight ?? 0))) : saved;
        vl.scrollToOffset(target);
      });
    } else {
      stickRef.current = true;
    }
  }, [activeConversationId, visibleMessages.length, virtualizer]);

  const onScroll = React.useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distFromBottom < 80;
    stickRef.current = nearBottom;
    setRailScrollable((prev) => {
      const next = el.scrollHeight > el.clientHeight + 80;
      return prev === next ? prev : next;
    });
    setShowJumpBottom((prev) => {
      const next = distFromBottom > 180;
      return prev === next ? prev : next;
    });
    const now = Date.now();
    if (
      activeConversationId &&
      lastRestoredConvRef.current === activeConversationId &&
      now - lastScrollSave.current > 100
    ) {
      lastScrollSave.current = now;
      saveScrollPosition(activeConversationId, el.scrollTop);
    }
  }, [activeConversationId, saveScrollPosition]);

  // Capture the latest stream() so the wake listener below always launches
  // the autoWake run with current provider/model/mode without re-subscribing.
  const streamRef = React.useRef(stream);
  React.useEffect(() => {
    streamRef.current = stream;
  }, [stream]);

  // Deferred autoWake runs: if the wake arrives while the conversation is
  // still streaming, hold it here and fire it once streaming stops (instead of
  // dropping the event and losing the auto-synthesis forever).
  const deferredWakeRef: React.MutableRefObject<string | null> = React.useRef(null);

  // Server re-emits `wake` on every SSE (re)connect while its delivery grant is
  // still pending (`hasPendingWakeGrant`). Without a client-side single-flight
  // guard, a reconnect racing the in-flight sentinel run would queue a SECOND
  // auto-synthesis — the twice, with a duplicate final answer. We mark the
  // conversation as launched the moment a wake is accepted, and only release
  // the guard when that sentinel run actually settles on the client. Note the
  // guard is per-conversation and scoped to the client lifetime — a genuinely
  // NEW delivery (a later batch in the same conversation) publishes a fresh
  // wake event that the release below lets through.
  const autoWakeLaunchRef: React.MutableRefObject<Set<string>> = React.useRef(new Set());

  const runAutoWake = React.useCallback(async (convId: string) => {
    const st = useAppStore.getState();
    const conv = st.conversations.find((c) => c.id === convId);
    try {
      await streamRef.current(
        {
          conversationId: convId,
          message: "",
          provider: st.selectedProvider,
          model: st.selectedModel,
          mode: (conv?.mode as "agent" | "chat" | "architect") ?? st.composerMode,
          systemPrompt: st.systemPrompt,
          thinkingLevel: st.thinkingLevel as any,
          mcpServerIds: st.mcpServers
            .filter((s) => s.status === "connected")
            .map((s) => s.id),
          autoWake: true,
        },
        "",
        { skipUserAppend: true, autoWake: true },
      );
    } finally {
      // The run has settled (completed, errored, or was stopped). Release the
      // single-flight guard so a NEW delivery cycle for this conversation can
      // synthesize again; the server grant consumed by this run is gone, so it
      // can never double-authorize the same wake.
      autoWakeLaunchRef.current.delete(convId);
    }
  }, []);

  const launchAutoWake = React.useCallback(
    async (convId: string) => {
      if (autoWakeLaunchRef.current.has(convId)) return;
      autoWakeLaunchRef.current.add(convId);
      const st = useAppStore.getState();
      if (st.streamingStateByConversation[convId]?.isStreaming) {
        // Conversation busy with a user turn — queue until it stops. The
        // conversation stays marked so a replayed wake cannot double-defer.
        deferredWakeRef.current = convId;
        return;
      }
      if (deferredWakeRef.current === convId) deferredWakeRef.current = null;
      await runAutoWake(convId);
    },
    [runAutoWake],
  );

  // Background subagent delivery → autoWake synthesis. When the executor hands
  // pending subagents to the delivery watcher, the main turn ends immediately;
  // once every report is posted as a user-role message in this conversation,
  // the server publishes a `wake` event on the subagents SSE route. The server
  // re-emits it on (re)connect, so a missed event is replayed.
  //
  // Subagent tool approvals do NOT arrive here: they are user-scoped (a
  // worker may block in a background conversation) and are owned by
  // `useSubagentPermissionStream`.
  React.useEffect(() => {
    if (!activeConversationId) return;
    // Pending conversations have no DB row yet — no subagent wake can exist.
    if (isPendingConversationId(activeConversationId)) return;
    if (typeof EventSource === "undefined") return;

    return subscribeSubagentStream(activeConversationId, {
      onWake: () => {
        void launchAutoWake(activeConversationId);
      },
    });
  }, [activeConversationId, launchAutoWake]);

  // Flush a deferred auto-wake once the conversation stops streaming.
  const isConversationStreaming = useAppStore((s) =>
    activeConversationId
      ? s.streamingStateByConversation[activeConversationId]?.isStreaming ?? false
      : false,
  );
  React.useEffect(() => {
    const convId = deferredWakeRef.current;
    if (!convId) return;
    if (!isConversationStreaming) {
      deferredWakeRef.current = null;
      // Run directly (not through `launchAutoWake`): the single-flight guard
      // was already set on accept, so relaunching via it would be a no-op.
      void runAutoWake(convId);
    }
  }, [isConversationStreaming, runAutoWake]);

  // Active session sync: when a conversation is marked as streaming (including
  // after a browser hard refresh or tab reload), periodically refresh messages
  // and recover pending questions/permissions until the background executor completes.
  // Skipped while a live SSE stream is attached (streamingMessageId set) — a
  // mid-stream refresh would overwrite streamed content with the still-empty
  // server stub row (see executor queue-rotation notes).
  const liveStreamingMessageId = useAppStore(
    (s) =>
      s.streamingStateByConversation[activeConversationId ?? ""]?.streamingMessageId ?? null,
  );
  React.useEffect(() => {
    if (!activeConversationId || !isConversationStreaming || liveStreamingMessageId) return;

    let stopped = false;
    const tick = async () => {
      if (typeof document !== "undefined" && document.hidden) return;
      const st = useAppStore.getState();
      void st.recoverQuestionPrompt(activeConversationId);
      void st.recoverPermissionPrompt(activeConversationId);
      // Cheap take=1 probe first; only a settled (idle) server run warrants
      // the full-transcript refresh, which also flips streaming off.
      const probe = await probeServerRun(activeConversationId);
      if (!stopped && probe === "idle") {
        void useAppStore.getState().refreshMessages(activeConversationId);
      }
    };
    const interval = setInterval(() => void tick(), 5000);

    return () => {
      stopped = true;
      clearInterval(interval);
    };
  }, [activeConversationId, isConversationStreaming, liveStreamingMessageId]);

  const handleSend = React.useCallback(
    async (
      text: string,
      attachmentIds?: string[],
      attachmentMetas?: AttachmentDTO[],
      opts?: {
        messageId?: string;
        conversationId?: string;
        provider?: ProviderId;
        model?: string;
        mode?: AgentMode;
        systemPrompt?: string;
      },
    ) => {
      let convId = opts?.conversationId ?? activeConversationId;
      if (!convId) {
        try {
          await createConversation();
          convId = useAppStore.getState().activeConversationId;
        } catch {
          toast.error(t("failed_create_conversation"));
          return;
        }
      }
      if (!convId) {
        toast.error(t("no_active_conversation"));
        return;
      }
      const realConvId = await ensureRealConversation(convId);
      if (!realConvId) {
        toast.error(t("failed_create_conversation"));
        return;
      }
      convId = realConvId;
      stickRef.current = true;
      const ctxConfig = useAppStore.getState().contextConfig;
      await stream(
        {
          conversationId: convId,
          message: text,
          provider: opts?.provider ?? selectedProvider,
          model: opts?.model ?? selectedModel,
          mode: opts?.mode ?? composerMode,
          systemPrompt: opts?.systemPrompt ?? systemPrompt,
          thinkingLevel: useAppStore.getState().thinkingLevel as any,
          mcpServerIds: mcpServers
            .filter((s) => s.status === "connected")
            .map((s) => s.id),
          ...(attachmentIds ? { attachmentIds } : {}),
          ...(opts?.messageId ? { messageId: opts.messageId } : {}),
          contextConfig: ctxConfig,
        },
        text,
        {
          attachments: attachmentMetas,
          skipUserAppend: !!opts?.messageId,
        },
      );
    },
    [activeConversationId, createConversation, ensureRealConversation, stream, selectedProvider, selectedModel, composerMode, systemPrompt, mcpServers, t],
  );

  // Queue a message into the running agent loop (no interrupt). Persisted in
  // app-store + localStorage so queued items survive refresh and can be
  // edited/cancelled while pending.
  const handleQueue = React.useCallback(
    async (
      text: string,
      attachmentIds?: string[],
      attachmentMetas?: AttachmentDTO[],
    ): Promise<boolean> => {
      let convId = activeConversationId;
      if (!convId) {
        try {
          await createConversation();
          convId = useAppStore.getState().activeConversationId;
        } catch {
          toast.error(t("failed_create_conversation"));
          return false;
        }
      }
      if (!convId) {
        toast.error(t("no_active_conversation"));
        return false;
      }
      const realConvId = await ensureRealConversation(convId);
      if (!realConvId) {
        toast.error(t("failed_create_conversation"));
        return false;
      }
      return useAppStore
        .getState()
        .queueUserMessage(realConvId, text, attachmentIds, attachmentMetas);
    },
    [activeConversationId, createConversation, ensureRealConversation, t],
  );

  // Auto-send queued messages a finished run never answered (a fresh run
  // picks them up). Re-checks live store state before each item so a single
  // fallback run that answers multiple already-persisted queued rows never
  // double-sends the remaining ones.
  const flushQueuedFallback = React.useCallback(
    async (convId: string) => {
      const st = useAppStore.getState();
      const pending = st.queuedMessagesByConversation[convId] ?? [];
      if (pending.length === 0) return;
      if (st.streamingStateByConversation[convId]?.isStreaming) return;
      if (st.rateLimitRetry?.conversationId === convId) return;

      for (const p of pending) {
        const latest = useAppStore.getState();
        if (latest.streamingStateByConversation[convId]?.isStreaming) break;
        if (latest.rateLimitRetry?.conversationId === convId) break;
        const stillQueued = (latest.queuedMessagesByConversation[convId] ?? []).some((q) => q.id === p.id);
        if (!stillQueued) continue;

        const answered = new Set(latest.queuedAnsweredByConversation[convId] ?? []);
        const msgs = latest.messagesByConversation[convId] ?? (convId === latest.activeConversationId ? latest.messages : []);
        if (answered.has(p.id) || hasRealAssistantResponseAfter(msgs, p.id)) {
          latest.markQueuedAnswered(convId, [p.id]);
          continue;
        }

        const conv = latest.conversations.find((c) => c.id === convId);
        try {
          await handleSend(p.text, p.attachmentIds, p.attachmentMetas, {
            messageId: p.id,
            conversationId: convId,
            provider: conv?.provider,
            model: conv?.model,
            mode: conv?.mode,
            systemPrompt: conv?.systemPrompt ?? undefined,
          });
          const after = useAppStore.getState();
          if (after.rateLimitRetry?.conversationId === convId) {
            break;
          }
          // stream() swallows run errors into an assistant error bubble —
          // only mark answered when a real reply landed, else leave queued.
          const afterMsgs =
            after.messagesByConversation[convId] ?? (convId === after.activeConversationId ? after.messages : []);
          if (!hasRealAssistantResponseAfter(afterMsgs, p.id)) break;
          after.markQueuedAnswered(convId, [p.id]);
        } catch {
          break;
        }
      }
    },
    [handleSend],
  );

  // Explicit user stop: drop this conversation's queued-turn fallback markers
  // BEFORE stopping, so the stop-transition below doesn't immediately
  // auto-start a fresh run answering them.
  const stopConversation = React.useCallback(
    (convId: string) => {
      useAppStore.getState().clearQueuedMessages(convId);
      stop(convId);
    },
    [stop],
  );

  // Stable Stop handler for the memoized composer.
  const handleStop = React.useCallback(() => {
    const activeId = useAppStore.getState().activeConversationId;
    if (activeId) stopConversation(activeId);
    else stop();
  }, [stopConversation, stop]);

  // Accept prompts steered from the floating HermOS logo mini bar (web or Tauri).
  React.useEffect(() => {
    const dispatchMiniPrompt = (text: string) => {
      const state = useAppStore.getState();
      const convId = state.activeConversationId;
      const streaming = convId
        ? Boolean(state.streamingStateByConversation[convId]?.isStreaming)
        : state.isStreaming;
      if (streaming) {
        void handleQueue(text);
      } else {
        void handleSend(text);
      }
    };
    const onWebPrompt = (evt: Event) => {
      const text = (evt as CustomEvent<{ text?: string }>).detail?.text?.trim();
      if (text) dispatchMiniPrompt(text);
    };
    window.addEventListener("hermos:computer-mini-prompt", onWebPrompt);

    const onBrowserElementComment = (evt: Event) => {
      const entry = (evt as CustomEvent<BrowserElementComment>).detail;
      if (!entry?.element?.selector || !entry?.comment) return;
      const formatted = formatElementCommentForAgent(entry);
      if (entry.mode === "draft") {
        const cur = useAppStore.getState().composerDraft;
        const next = cur.trim() ? `${cur.trimEnd()}\n\n${formatted}` : formatted;
        useAppStore.getState().setComposerDraft(next);
        return;
      }
      dispatchMiniPrompt(formatted);
    };
    window.addEventListener("hermos:browser-element-comment", onBrowserElementComment);

    let unlistenTauri: (() => void) | undefined;
    let cancelled = false;
    if (isTauri()) {
      void import("@tauri-apps/api/event")
        .then(({ listen }) =>
          listen<{ text?: string }>("hermos:computer-prompt", (e) => {
            const text = e.payload?.text?.trim();
            if (text) dispatchMiniPrompt(text);
          }),
        )
        .then((fn) => {
          if (cancelled) fn();
          else unlistenTauri = fn;
        })
        .catch(() => {});
    }

    return () => {
      cancelled = true;
      window.removeEventListener("hermos:computer-mini-prompt", onWebPrompt);
      window.removeEventListener("hermos:browser-element-comment", onBrowserElementComment);
      unlistenTauri?.();
    };
  }, [handleSend, handleQueue]);

  // Trigger the fallback for EVERY conversation that stops streaming.
  // Delay slightly so the done event's queuedAnsweredIds propagate first.
  const streamingByConv = useAppStore((s) => s.streamingStateByConversation);
  const wasStreamingRef = React.useRef<Record<string, boolean>>({});
  const flushTimersRef = React.useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  React.useEffect(() => {
    const stopped: string[] = [];
    for (const [convId, st] of Object.entries(streamingByConv)) {
      const was = wasStreamingRef.current[convId];
      if (was && !st?.isStreaming) stopped.push(convId);
      wasStreamingRef.current[convId] = !!st?.isStreaming;
    }
    for (const convId of stopped) {
      if (flushTimersRef.current[convId]) clearTimeout(flushTimersRef.current[convId]);
      flushTimersRef.current[convId] = setTimeout(() => {
        delete flushTimersRef.current[convId];
        void flushQueuedFallback(convId);
      }, 600);
    }
  }, [streamingByConv, flushQueuedFallback]);

  // Also recover persisted queued messages after a page refresh if the server
  // run already settled while the tab was away.
  const activeQueuedCount = useAppStore((s) =>
    activeConversationId ? (s.queuedMessagesByConversation[activeConversationId]?.length ?? 0) : 0,
  );
  React.useEffect(() => {
    if (!activeConversationId || isConversationStreaming || activeQueuedCount === 0) return;
    if (visibleMessages.length === 0) return;
    const timer = setTimeout(() => {
      void flushQueuedFallback(activeConversationId);
    }, 600);
    return () => clearTimeout(timer);
  }, [activeConversationId, isConversationStreaming, activeQueuedCount, visibleMessages.length, flushQueuedFallback]);

  React.useEffect(() => {
    return () => {
      for (const timer of Object.values(flushTimersRef.current)) {
        clearTimeout(timer);
      }
      flushTimersRef.current = {};
    };
  }, []);

  return (
    <div className="flex h-full flex-col bg-background">
      <div className="relative min-h-0 flex-1">
        <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 z-10 h-4 bg-gradient-to-b from-background/80 to-transparent" />
        <div
          ref={scrollRef}
          onScroll={onScroll}
          className="h-full min-h-0 overflow-y-auto [overflow-anchor:none]"
        >
          {visibleMessages.length === 0 ? (
            <EmptyState onPick={(p) => setComposerDraft(p)} />
          ) : (
            <div
              ref={listRef}
              className="relative w-full"
              style={{ height: virtualizer.getTotalSize() }}
            >
              {virtualizer.getVirtualItems().map((virtualRow) => {
                const m = visibleMessages[virtualRow.index];
                if (!m) return null;
                return (
                  <div
                    key={virtualRow.key}
                    data-index={virtualRow.index}
                    ref={virtualizer.measureElement}
                    className="absolute top-0 start-0 w-full"
                    style={{ transform: `translateY(${virtualRow.start}px)` }}
                  >
                    <div className={cn("mx-auto px-4 py-2", conversationWidthClass(conversationWidth))}>
                      <MemoizedMessageRow message={m} index={virtualRow.index} />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        {showRail && (
          <div className="pointer-events-none absolute bottom-4 right-1.5 top-16 z-10 flex w-5 flex-col items-center">
            <div aria-hidden className="absolute bottom-1 top-1 w-px bg-border/70" />
            <div className="flex h-full flex-col items-center justify-evenly">
              {userDots.map((d) => (
                <div key={d.id} className="group pointer-events-auto relative flex items-center justify-center">
                  <button
                    type="button"
                    onClick={() => jumpToMessage(d.index)}
                    aria-label={d.preview || t("jump_to_message")}
                    title={d.preview || t("jump_to_message")}
                    className="flex size-5 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="size-2 rounded-full bg-muted-foreground/70 ring-2 ring-background transition-all group-hover:scale-125 group-hover:bg-brand group-focus-visible:bg-brand" />
                  </button>
                  <span className="pointer-events-none absolute right-full top-1/2 mr-2 hidden max-w-[260px] -translate-y-1/2 truncate whitespace-nowrap rounded-lg border border-border/80 bg-popover/95 px-2.5 py-1 text-[11px] font-medium text-popover-foreground shadow-lg backdrop-blur-md group-hover:block">
                    {d.preview || t("jump_to_message")}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
        {showJumpBottom && visibleMessages.length > 0 && (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="chat-jump-bottom"
              aria-label="Jump to latest message"
              onClick={() => {
                stickRef.current = true;
                setShowJumpBottom(false);
                if (visibleMessages.length > 0) {
                  virtualizer.scrollToIndex(visibleMessages.length - 1, { align: "end" });
                }
              }}
              className="pointer-events-auto h-7 rounded-full border-border/80 bg-background/85 px-3 text-[11px] font-medium text-foreground shadow-md backdrop-blur-md transition-all hover:bg-card hover:shadow-lg gap-1.5"
            >
              {isConversationStreaming && (
                <span className="size-1.5 rounded-full bg-brand animate-pulse" aria-hidden />
              )}
              <ArrowDown className="size-3.5 text-muted-foreground" />
              <span>Latest</span>
            </Button>
          </div>
        )}
      </div>
      <LiveCompactionBanner />
      <RateLimitRetryBanner onStop={stopConversation} />
      <MemoComposer onSend={handleSend} onQueue={handleQueue} onStop={handleStop} />
    </div>
  );
});

// Memoized composer: ChatView re-renders on every virtualizer measurement
// (container resizes during panel drags), and without memo each of those
// reconciles the entire composer subtree (pickers, popovers, buttons).
// Safe: all behavior flows from internal state + store subscriptions, which
// still update; only identical-props parent renders are skipped.
const MemoComposer = React.memo(Composer);

// Delivered reports carry optional status and trusted attributes (see
// subagent-queue.ts buildReportMessage); all variants must render as result
// lines, never as raw XML user messages.
type SubagentResultStatus = "ok" | "failed" | "cancelled";

const SUBAGENT_REPORT_RE = /^<subagent_report\s+([^>]*)>[\s\S]*?<\/subagent_report>\s*$/;
// Legal legacy prefixes carry an optional worker name on the same line:
// `[Subagent results] name: ...`, `[Subagent results] (name)`, ...
const LEGACY_SUBAGENT_RE =
  /^\[Subagent (results|failed)\](?:[ \t]+(?:\(([^)\r\n]{1,80})\)|([^\r\n:]{1,60}):))?/;

function decodeEntities(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function readReportAttr(attrs: string, attr: string): string | null {
  const m = new RegExp(`(?:^|\\s)${attr}="([^"]*)"`).exec(attrs);
  return m ? decodeEntities(m[1]) : null;
}

function parseSubagentResult(content: string): { name: string | null; status: SubagentResultStatus } | null {
  const trimmed = content.trim();
  const report = SUBAGENT_REPORT_RE.exec(trimmed);
  if (report) {
    const status = readReportAttr(report[1], "status");
    return {
      name: readReportAttr(report[1], "name") || null,
      status: status === "failed" ? "failed" : status === "cancelled" ? "cancelled" : "ok",
    };
  }
  const legacy = LEGACY_SUBAGENT_RE.exec(trimmed);
  if (!legacy) return null;
  const legacyName = legacy[2] ?? legacy[3];
  return {
    name: legacyName?.trim() || null,
    status: legacy[1] === "failed" ? "failed" : "ok",
  };
}

function SubagentResultLine({ result }: { result: { name: string | null; status: SubagentResultStatus } }) {
  const subject = result.name ?? "subagent";
  const label =
    result.status === "ok" ? `messaged from ${subject}` : `messaged from ${subject} — ${result.status}`;
  return (
    <div
      role="separator"
      aria-label={label}
      className="my-4 flex items-center gap-3 text-[11px] font-mono text-muted-foreground/60 select-none"
    >
      <div className="h-px flex-1 bg-border/40" />
      <span className="min-w-0 truncate">{label}</span>
      <div className="h-px flex-1 bg-border/40" />
    </div>
  );
}

function CompactionSummaryRow({ content }: { content: string }) {
  const [expanded, setExpanded] = React.useState(true);
  const [copied, setCopied] = React.useState(false);
  const { t } = useTranslation();
  const summaryText = extractCompactionSummary(content);

  const copySummary = async () => {
    try {
      await navigator.clipboard.writeText(summaryText);
      setCopied(true);
      toast.success(t("copied"));
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard unavailable */
    }
  };

  return (
    <div className="my-3 rounded-2xl border border-border/70 bg-card/60 shadow-xs overflow-hidden transition-all text-start">
      <div className="flex items-center justify-between gap-2 px-4 py-2.5 bg-muted/30 border-b border-border/40">
        <button
          className="flex items-center gap-2 min-w-0 flex-1 select-none text-left hover:opacity-80 transition-opacity"
          onClick={() => setExpanded(!expanded)}
          aria-expanded={expanded}
          type="button"
        >
          <Layers className="size-4 text-brand shrink-0" />
          <span className="font-medium text-xs text-foreground/90 truncate">
            {t("context_compacted", { defaultValue: "Context Compacted" })}
          </span>
          <span className="text-[10px] text-muted-foreground bg-muted px-1.5 py-0.5 rounded font-mono">
            {t("summary", { defaultValue: "Summary" })}
          </span>
          <span className="ms-auto text-muted-foreground/70 p-0.5">
            {expanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
          </span>
        </button>
        <Button
          variant="ghost"
          size="sm"
          className="h-6 w-6 p-0 shrink-0 text-muted-foreground hover:text-foreground"
          onClick={copySummary}
          type="button"
          title={t("copy")}
        >
          {copied ? <Check className="size-3 text-brand" /> : <Copy className="size-3" />}
        </Button>
      </div>
      {expanded && (
        <div className="px-4 py-3.5 text-xs leading-relaxed text-foreground/80 font-sans space-y-2 [&_h2]:text-xs [&_h2]:font-semibold [&_h3]:text-xs [&_h3]:font-semibold [&_p]:my-1.5 [&_ul]:my-1.5 [&_ol]:my-1.5">
          <MarkdownContent content={summaryText} />
        </div>
      )}
    </div>
  );
}

function MessageRow({ message }: { message: UIMessage; index: number }) {
  const { t: tRow } = useTranslation();
  const [assistantCopied, setAssistantCopied] = React.useState(false);

  if (message.role === "user" && isInternalAgentMessage(message.content)) {
    return null;
  }

  const isCompaction = isCompactionMarker(message.content);
  const subagentResult = message.role === "user" ? parseSubagentResult(message.content) : null;
  const isSubagentResult = subagentResult !== null;
  const isUser = message.role === "user" && !isSubagentResult && !isCompaction;
  const isAssistant = message.role === "assistant";

  if (isCompaction) {
    return (
      <div className="scroll-mt-24" data-message-id={message.id}>
        <CompactionSummaryRow content={message.content} />
      </div>
    );
  }

  if (subagentResult) {
    return (
      <div className="scroll-mt-24" data-message-id={message.id}>
        <SubagentResultLine result={subagentResult} />
      </div>
    );
  }

  if (isUser) {
    return <UserMessageRow message={message} />;
  }

  // Empty finalized assistant stubs (e.g. the dropped /compact confirmation
  // row) carry no text, work, or error - rendering them would leave a blank
  // bubble with a hover toolbar.
  const hasRenderableWork =
    (message.content ?? "").trim().length > 0 ||
    (message.thinking ?? "").trim().length > 0 ||
    (message.segments?.length ?? 0) > 0 ||
    (message.liveToolCalls?.length ?? 0) > 0 ||
    !!message.error;
  if (isAssistant && !message.streaming && !hasRenderableWork) {
    return null;
  }

  return (
    <div className="scroll-mt-24 group" data-message-id={message.id}>
      <div>
        <MessageRenderer message={message} />
        {isAssistant && !message.streaming && (message.content ?? "").trim().length > 0 && (
          <div className="mt-1 flex items-center justify-end gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-within:opacity-100 transition-opacity pointer-coarse:opacity-100">
            <Button
              variant="ghost"
              size="sm"
              className="h-6 rounded-full px-2 gap-1 text-muted-foreground/80 hover:bg-muted/70 hover:text-foreground text-[10px]"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(message.content);
                  setAssistantCopied(true);
                  setTimeout(() => setAssistantCopied(false), 2000);
                } catch {
                  /* clipboard unavailable */
                }
              }}
              aria-label={tRow("copy")}
              type="button"
            >
              {assistantCopied ? <Check className="size-3 text-brand" /> : <Copy className="size-3" />}
              <span>{assistantCopied ? tRow("copied") : tRow("copy")}</span>
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

/** User message — bubble card using the right panel theme color (card). */
function UserMessageRow({ message }: { message: UIMessage }) {
  const [busy, setBusy] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  // Per-conversation streaming flag (primitive boolean) — a global `isStreaming`
  // subscription would re-render every user bubble on any conversation's flush.
  const isStreaming = useAppStore(
    (s) => s.streamingStateByConversation[activeConversationId ?? ""]?.isStreaming ?? false,
  );
  const isQueued = useAppStore((s) =>
    activeConversationId
      ? (s.queuedMessagesByConversation[activeConversationId] ?? []).some((q) => q.id === message.id)
      : false,
  );
  const setComposerDraft = useAppStore((s) => s.setComposerDraft);
  const removeMessageAndAfter = useAppStore((s) => s.removeMessageAndAfter);
  const closeAllFileTabs = useAppStore((s) => s.closeAllFileTabs);
  const setPreTurnCheckpoint = useAppStore((s) => s.setPreTurnCheckpoint);
  const branchConversation = useAppStore((s) => s.branchConversation);
  const setEditingMessageId = useAppStore((s) => s.setEditingMessageId);
  const { t, language } = useTranslation();

  const startEdit = (e: React.MouseEvent) => {
    e.stopPropagation();
    if ((isStreaming && !isQueued) || busy) return;
    setEditingMessageId(message.id);
    setComposerDraft(cleanUserMessageContent(message.content));
  };

  const cancelQueued = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!activeConversationId || busy) return;
    setBusy(true);
    try {
      await useAppStore.getState().cancelQueuedMessage(activeConversationId, message.id);
    } finally {
      setBusy(false);
    }
  };

  const copyPrompt = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(cleanUserMessageContent(message.content));
      setCopied(true);
      toast.success(t("prompt_copied"));
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error(t("failed_copy_prompt"));
    }
  };

  const branch = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isStreaming || busy) return;
    setBusy(true);
    try {
      const createdId = await branchConversation(message.id);
      if (createdId) {
        toast.success(t("branched_success"));
      }
    } catch {
      toast.error(t("branch_failed"));
    } finally {
      setBusy(false);
    }
  };

  // Ref-based guard: `busy` state only flips after re-render, so two rapid
  // clicks would both pass and fire two DELETEs — the loser 404s ("Undo
  // failed") or double-applies. The ref flips synchronously.
  const undoBusyRef = React.useRef(false);
  const [confirmState, setConfirmState] = React.useState<UndoConfirmState | null>(null);
  const [confirming, setConfirming] = React.useState(false);

  const finishUndoUi = React.useCallback(
    (restoredCount: number, convId: string) => {
      setPreTurnCheckpoint(null);
      closeAllFileTabs();
      removeMessageAndAfter(message.id, convId);
      setComposerDraft(cleanUserMessageContent(message.content));
      if (restoredCount > 0) {
        toast.success(t("all_files_reverted"));
      } else {
        toast.success(t("message_undone"));
      }
    },
    [message.id, message.content, setPreTurnCheckpoint, closeAllFileTabs, removeMessageAndAfter, setComposerDraft, t],
  );

  const runUndoDelete = React.useCallback(
    async (
      cid: string,
      body: { expected?: { path: string; hash: string | null }[]; revertFiles: boolean },
    ): Promise<{ ok: boolean; restoredFiles?: string[]; failed?: { id: string; error: string }[] } | null> => {
      try {
        return await apiDelete<{ ok: boolean; restoredFiles?: string[]; failed?: { id: string; error: string }[] }>(
          `/api/conversations/${encodeURIComponent(cid)}/messages/${encodeURIComponent(message.id)}`,
          { body, timeoutMs: 5 * 60_000 },
        );
      } catch (e) {
        if (e instanceof ApiRequestError && e.status === 404) {
          // Already undone (double-click loser, stale row): not an error —
          // sync the transcript to the server truth instead of toasting failure.
          try {
            await useAppStore.getState().refreshMessages(cid);
          } catch {
            /* refresh is best-effort */
          }
          toast.info(t("undo_already_undone"));
          return null;
        }
        throw e;
      }
    },
    [message.id, t],
  );

  const undo = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isStreaming || busy || undoBusyRef.current) return;
    undoBusyRef.current = true;
    setBusy(true);
    try {
      const cid = activeConversationId;
      if (!cid) return;
      // Step 1: server-computed revert plan (no changes). The dialog always
      // opens — even empty — so undo never fires silently.
      let preview: UndoPreview;
      try {
        const res = await apiPost<{ ok: boolean; preview: UndoPreview }>(
          `/api/conversations/${encodeURIComponent(cid)}/messages/${encodeURIComponent(message.id)}`,
          {},
          { timeoutMs: 60_000 },
        );
        preview = res.preview;
      } catch {
        toast.error(t("undo_preview_failed"));
        return;
      }
      // The Confirm dialog ALWAYS appears — even with zero file changes
      // (it then shows the transcript-only note). Undo never fires silently.
      setConfirmState({ messageId: message.id, preview: preview ?? { files: [], expected: [], attempted: 0, dirsRemoved: 0 } });
    } catch {
      toast.error(t("undo_failed"));
    } finally {
      undoBusyRef.current = false;
      setBusy(false);
    }
  };

  const confirmUndo = async (revertFiles: boolean) => {
    const cid = activeConversationId;
    const plan = confirmState?.preview;
    if (!cid || !plan || undoBusyRef.current) return;
    undoBusyRef.current = true;
    setConfirming(true);
    try {
      const res = await runUndoDelete(cid, { expected: plan.expected, revertFiles });
      if (!res) {
        // 404 path already handled (info toast + refresh) inside runUndoDelete.
        setConfirmState(null);
        return;
      }
      setConfirmState(null);
      finishUndoUi(res.restoredFiles?.length ?? 0, cid);
      if ((res as { filesSkipped?: boolean }).filesSkipped) {
        // Containment had no workspace root: transcript trimmed, files
        // deliberately left alone — say so loudly, not as success.
        toast.warning(t("undo_files_skipped"));
      }
      // Refresh server truth behind the optimistic truncation (heals any
      // in-flight divergence without resurrecting tombstoned rows).
      try {
        await useAppStore.getState().refreshMessages(cid);
      } catch {
        /* best-effort */
      }
      try {
        await useAppStore.getState().refreshCheckpoints(cid);
      } catch {
        /* best-effort */
      }
      try {
        await useAppStore.getState().loadConversationArtifacts(cid);
      } catch {
        /* best-effort */
      }
    } catch (e) {
      if (e instanceof ApiRequestError && e.status === 429) {
        // Another undo holds the per-conversation lock (dual-modal confirm
        // race). Dialog stays open — retry after the first one releases it.
        toast.info(t("undo_in_progress_retry"));
        return;
      }
      if (e instanceof ApiRequestError && e.status === 409) {
        // Files moved under us since the preview: show the FRESH server
        // plan (in details) instead of applying a stale one.
        const details = e.details as { preview?: UndoPreview } | undefined;
        if (details?.preview) {
          setConfirmState({ messageId: message.id, preview: details.preview, refreshed: true });
          toast.warning(t("undo_files_changed"));
        } else {
          setConfirmState(null);
          toast.error(t("undo_failed"));
        }
        return;
      }
      if (e instanceof ApiRequestError && e.status === 500) {
        // Partial/failed restore: transcript KEPT server-side by design —
        // surface the failure loudly, refresh, do NOT truncate locally.
        const details = e.details as { failed?: { id: string; error: string }[] } | undefined;
        const first = details?.failed?.[0]?.error;
        toast.error(first ? `${t("undo_failed")}: ${first}` : t("undo_failed"));
        try {
          await useAppStore.getState().refreshMessages(cid);
        } catch {
          /* best-effort */
        }
        return;
      }
      toast.error(t("undo_failed"));
    } finally {
      setConfirming(false);
      undoBusyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="group scroll-mt-24 pb-1" data-message-id={message.id}>
      <div className="w-full rounded-2xl border border-border/70 bg-card/90 px-4 py-3.5 text-start text-card-foreground shadow-xs transition-all hover:border-border/90 hover:shadow-sm [&_p:first-child]:mt-0 [&_p:last-child]:mb-0">
        <MessageRenderer message={message} />
      </div>
      {!message.streaming && (
        <div className="mt-1 flex items-center justify-end gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-within:opacity-100 transition-opacity pointer-coarse:opacity-100">
          {isQueued && (
            <>
              <span className="inline-flex items-center gap-1 rounded-full bg-brand/10 px-2 py-0.5 text-[10px] font-medium text-brand me-auto">
                <Clock className="size-2.5" />
                {tOr("queued", "Queued", language)}
              </span>
              <Button
                variant="ghost"
                size="sm"
                className="h-5 px-1.5 gap-1 text-muted-foreground/75 hover:text-destructive text-[10px]"
                onClick={cancelQueued}
                disabled={busy}
                aria-label={tOr("cancel_queued_message", "Cancel queued message", language)}
                type="button"
              >
                <X className="size-3" />
                <span>{t("cancel")}</span>
              </Button>
            </>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="h-5 px-1.5 gap-1 text-muted-foreground/75 hover:text-foreground text-[10px]"
            onClick={copyPrompt}
            aria-label={t("copy")}
            type="button"
          >
            {copied ? <Check className="size-3 text-brand" /> : <Copy className="size-3" />}
            <span>{copied ? t("copied") : t("copy")}</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-5 px-1.5 gap-1 text-muted-foreground/75 hover:text-foreground text-[10px]"
            onClick={startEdit}
            disabled={(isStreaming && !isQueued) || busy}
            aria-label={t("edit")}
            type="button"
          >
            <Pencil className="size-3" />
            <span>{t("edit")}</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-5 px-1.5 gap-1 text-muted-foreground/75 hover:text-foreground text-[10px]"
            onClick={undo}
            disabled={isStreaming || busy}
            aria-label={t("undo")}
            type="button"
          >
            <Undo2 className="size-3" />
            <span>{t("undo")}</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-5 px-1.5 gap-1 text-muted-foreground/75 hover:text-foreground text-[10px]"
            onClick={branch}
            disabled={isStreaming || busy}
            aria-label={t("branch")}
            type="button"
          >
            <GitBranch className="size-3" />
            <span>{t("branch")}</span>
          </Button>
        </div>
      )}
      <ConfirmUndoDialog
        state={confirmState}
        confirming={confirming}
        onCancel={() => {
          if (!confirming) {
            setConfirmState(null);
            undoBusyRef.current = false;
            setBusy(false);
          }
        }}
        onConfirm={(revertFiles) => void confirmUndo(revertFiles)}
      />
    </div>
  );
}

export const MemoizedMessageRow = React.memo(MessageRow, (prev, next) => {
  if (prev.index !== next.index) return false;
  if (prev.message === next.message) return true;
  return (
    prev.message.id === next.message.id &&
    prev.message.content === next.message.content &&
    prev.message.thinking === next.message.thinking &&
    prev.message.role === next.message.role &&
    prev.message.streaming === next.message.streaming &&
    prev.message.segments === next.message.segments &&
    prev.message.liveToolCalls === next.message.liveToolCalls &&
    prev.message.tokensIn === next.message.tokensIn &&
    prev.message.tokensOut === next.message.tokensOut &&
    prev.message.latencyMs === next.message.latencyMs &&
    prev.message.error === next.message.error
  );
});

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

function LiveCompactionBanner() {
  const { language } = useTranslation();
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const conversationWidth = useAppStore((s) => s.conversationWidth);
  const compaction = useAppStore((s) =>
    activeConversationId ? (s.compactionByConversation[activeConversationId] ?? null) : null,
  );
  const [expanded, setExpanded] = React.useState(true);
  const scrollBoxRef = React.useRef<HTMLDivElement | null>(null);
  const stickRef = React.useRef(true);
  const rafRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    if (compaction?.active) {
      setExpanded(true);
      stickRef.current = true;
    }
  }, [compaction?.compactionId, compaction?.active]);

  React.useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  React.useEffect(() => {
    if (!compaction?.active || !expanded || !compaction.summaryText) return;
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const el = scrollBoxRef.current;
      if (!el || !stickRef.current) return;
      if (el.scrollHeight > el.clientHeight) {
        el.scrollTop = el.scrollHeight;
      }
    });
  }, [compaction?.summaryText, compaction?.active, expanded]);

  if (!compaction || !compaction.active) return null;

  const phaseLabel =
    compaction.phase === "pruning"
      ? tOr("compacting_pruning", "Pruning old tool outputs…", language)
      : tOr("compacting_context", "Compacting context…", language);

  const viaLabel =
    compaction.via === "command"
      ? tOr("manual", "Manual", language)
      : compaction.via === "overflow"
        ? tOr("overflow", "Overflow", language)
        : tOr("auto", "Auto", language);

  return (
    <div
      data-testid="live-compaction-banner"
      role="status"
      aria-live="polite"
      className={cn("mx-auto w-full px-4 pt-2", conversationWidthClass(conversationWidth))}
    >
      <div className="rounded-xl border border-brand/30 bg-card/85 shadow-xs overflow-hidden">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex w-full items-center justify-between gap-2 px-3 py-2 bg-muted/30 hover:bg-muted/50 transition-colors text-start"
          aria-expanded={expanded}
        >
          <div className="flex items-center gap-2 min-w-0">
            <Loader2 className="size-3.5 text-brand animate-spin motion-reduce:animate-none shrink-0" />
            <Layers className="size-3.5 text-brand/80 shrink-0" />
            <span className="font-medium text-xs text-foreground truncate">{phaseLabel}</span>
            <span className="text-[10px] font-mono text-muted-foreground bg-muted px-1.5 py-0.5 rounded shrink-0">
              {viaLabel}
            </span>
            {typeof compaction.droppedCount === "number" && compaction.droppedCount > 0 && (
              <span className="text-[10px] font-mono tabular-nums text-muted-foreground shrink-0">
                {compaction.droppedCount} {compaction.droppedCount === 1 ? "msg" : "msgs"}
              </span>
            )}
            {typeof compaction.tokensBefore === "number" && compaction.tokensBefore > 0 && (
              <span className="text-[10px] font-mono tabular-nums text-muted-foreground/80 shrink-0">
                ~{formatCompactTokens(compaction.tokensBefore)} tok
              </span>
            )}
          </div>
          {compaction.summaryText && (
            <div className="text-muted-foreground/70 p-0.5 shrink-0">
              {expanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
            </div>
          )}
        </button>
        {expanded && compaction.summaryText && (
          <div
            ref={scrollBoxRef}
            onScroll={() => {
              const el = scrollBoxRef.current;
              if (!el) return;
              stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 16;
            }}
            className="max-h-40 overflow-y-auto overscroll-contain border-t border-border/40 px-3 py-2 text-xs text-foreground/80"
          >
            <MarkdownContent content={compaction.summaryText} streaming />
          </div>
        )}
      </div>
    </div>
  );
}

function RateLimitRetryBanner({ onStop }: { onStop: (conversationId: string) => void }) {
  const { t } = useTranslation();
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const rateLimitRetry = useAppStore((s) => s.rateLimitRetry);
  const isStreaming = useAppStore((s) =>
    activeConversationId
      ? s.streamingStateByConversation[activeConversationId]?.isStreaming ?? false
      : false,
  );
  // Render must stay pure — seed from the recorded start time and let the
  // interval drive the countdown.
  const [nowMs, setNowMs] = React.useState(() => rateLimitRetry?.startedAt ?? 0);

  React.useEffect(() => {
    if (!rateLimitRetry) return;
    setNowMs(Date.now());
    const interval = setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now - rateLimitRetry.startedAt > rateLimitRetry.retryAfterMs + 6000) {
        useAppStore.getState().setRateLimitRetry(null);
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [rateLimitRetry]);

  if (!rateLimitRetry || !isStreaming || rateLimitRetry.conversationId !== activeConversationId) return null;

  const elapsedMs = nowMs >= rateLimitRetry.startedAt ? nowMs - rateLimitRetry.startedAt : 0;
  const remainingSec = Math.max(0, Math.ceil((rateLimitRetry.retryAfterMs - elapsedMs) / 1000));

  return (
    <div className="mx-4 my-2 p-3 border border-amber-500/30 rounded-lg bg-amber-500/5 text-xs text-amber-800 dark:text-amber-300 flex items-center justify-between">
      <div className="flex items-center gap-2">
        <Loader2 className="size-4 shrink-0 animate-spin motion-reduce:animate-none" />
        <span>
          {t("rate_limit_reached")}.{" "}
          {t("retrying_in", {
            attempt: rateLimitRetry.attempt,
            maxAttempts: rateLimitRetry.maxAttempts,
            sec: remainingSec,
          })}
        </span>
      </div>
      <Button 
        size="sm" 
        variant="outline" 
        className="h-7 text-[10px] px-2 border-amber-500/30 text-amber-800 dark:text-amber-300 hover:bg-amber-500/10 font-medium" 
        onClick={() => onStop(activeConversationId)}
      >
        {t("cancel_run")}
      </Button>
    </div>
  );
}

