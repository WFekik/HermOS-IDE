"use client";

import * as React from "react";
import {
  ArrowLeft,
  Bot,
  Loader2,
  AlertTriangle,
  ShieldAlert,
  Maximize2,
  Minimize2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { apiGet } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { useTranslation } from "@/hooks/use-translation";
import { MessageRenderer } from "@/components/ide/message-renderer";
import { subscribeSubagentStream } from "@/lib/subagent-stream-client";
import type { Subagent, SubagentMessage } from "@/lib/ai/subagents";
import {
  useAppStore,
  type UIMessage,
  type LiveToolCall,
  type SubagentPartialToolCall,
} from "@/stores/app-store";

interface SubagentChatPanelProps {
  subagentId: string;
  onBack: () => void;
}

export function SubagentChatPanel({ subagentId, onBack }: SubagentChatPanelProps) {
  const { t } = useTranslation();
  const chatLayoutMode = useAppStore((s) => s.chatLayoutMode);
  const focusBrowserPanel = useAppStore((s) => s.focusBrowserPanel);
  const restoreChatLayout = useAppStore((s) => s.restoreChatLayout);
  const [subagent, setSubagent] = React.useState<Subagent | null>(null);
  const [messages, setMessages] = React.useState<SubagentMessage[] | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [liveContent, setLiveContent] = React.useState("");
  const [liveThinking, setLiveThinking] = React.useState<string | undefined>(undefined);
  const [liveToolCalls, setLiveToolCalls] = React.useState<SubagentPartialToolCall[]>([]);
  const [liveCreatedAt, setLiveCreatedAt] = React.useState("");

  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const stickRef = React.useRef(true);
  // Tracks the last observed turn/status signature for THIS session
  // so the `update` handler refetches across multi-step tool turns as well.
  const lastSeenRef = React.useRef<string | null>(null);
  const hadDraftRef = React.useRef<boolean>(false);
  // Sequencing guard: overlapping fetches (initial load, 5s poll, SSE-triggered
  // refetch) can resolve out of order; only the LATEST request may apply its
  // snapshot, or an older one could overwrite a newer transcript.
  const fetchSeqRef = React.useRef(0);

  // Load and poll subagent session details + message history
  const fetchHistory = React.useCallback(async (showLoading = false) => {
    const seq = ++fetchSeqRef.current;
    if (showLoading) setLoading(true);
    try {
      const data = await apiGet<{ subagent: Subagent; messages: SubagentMessage[] }>(
        `/api/agents/subagents/${encodeURIComponent(subagentId)}`,
        { query: { messages: "true" } }
      );
      if (seq !== fetchSeqRef.current) return; // superseded by a newer fetch
      setSubagent(data.subagent);
      setMessages(data.messages ?? []);
      setError(null);
    } catch (err) {
      if (seq !== fetchSeqRef.current) return;
      setError(err instanceof Error ? err.message : t("failed_load_subagent_details"));
    } finally {
      if (showLoading && seq === fetchSeqRef.current) setLoading(false);
    }
  }, [subagentId, t]);

  // Initial load
  React.useEffect(() => {
    void fetchHistory(true);
  }, [fetchHistory]);

  // Polling loop fallback for when the SSE subscription below can't be
  // established (no EventSource / flaky proxy). Cheap and short-lived — only
  // runs while the subagent is active.
  React.useEffect(() => {
    if (!subagent) return;
    const isRunning =
      subagent.status === "running" ||
      subagent.status === "pending" ||
      subagent.status === "awaiting_permission";
    if (!isRunning) return;

    const interval = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void fetchHistory(false);
    }, 5000);

    return () => clearInterval(interval);
  }, [subagent, fetchHistory]);

  // Live token-level & tool-call streaming via shared multiplexed SSE client.
  React.useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const convId = subagent?.conversationId;
    if (!convId) return;

    let refreshTimer: ReturnType<typeof setTimeout> | undefined;

    const unsubscribe = subscribeSubagentStream(convId, {
      onPartial: (sessionId, partial) => {
        if (sessionId !== subagentId || !partial) return;
        setLiveCreatedAt((prev) => prev || new Date().toISOString());
        setLiveContent(partial.content ?? "");
        setLiveThinking(partial.thinking ?? undefined);
        setLiveToolCalls(Array.isArray(partial.toolCalls) ? partial.toolCalls : []);
      },
      onUpdate: (list) => {
        const mine = list.find((s) => s.id === subagentId) ?? null;
        const hasDraft = Boolean(
          mine?.partial?.content ||
          mine?.partial?.thinking ||
          (mine?.partial?.toolCalls && mine.partial.toolCalls.length > 0),
        );
        if (mine && !hasDraft) {
          setLiveCreatedAt("");
          setLiveContent("");
          setLiveThinking(undefined);
          setLiveToolCalls([]);
        }
        if (!mine) return;

        // Include updatedAt & progress so multi-step tool turns where status stays
        // "running" still trigger immediate history reconciliation without 5s poll lag.
        const signature = `${mine.status}:${mine.updatedAt}:${mine.progress ?? ""}:${mine.pendingPermission?.approvalId ?? ""}`;
        const committed = hadDraftRef.current && !hasDraft;
        hadDraftRef.current = hasDraft;
        if (lastSeenRef.current === signature && !committed) return;
        lastSeenRef.current = signature;

        if (refreshTimer) clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => {
          void fetchHistory(false);
        }, 120);
      },
    });

    return () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      unsubscribe();
    };
  }, [subagent?.conversationId, subagentId, fetchHistory]);

  // Auto-scroll when messages update OR when live tokens/tools stream in.
  React.useEffect(() => {
    if (!stickRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, liveContent, liveThinking, liveToolCalls, subagent?.status]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    stickRef.current = nearBottom;
  };

  // Map subagent logs to UIMessage structure for MessageRenderer
  const fallbackCreatedAt =
    subagent?.createdAt != null ? String(subagent.createdAt) : "";
  const uiMessages = React.useMemo(() => {
    if (!messages) return [];
    return mapSubagentMessages(messages, fallbackCreatedAt);
  }, [messages, fallbackCreatedAt]);

  const status = subagent?.status || "pending";

  return (
    <div className="flex h-full flex-col bg-background">
      {/* Header */}
      <div className="flex items-center gap-2 border-b px-3 py-2 shrink-0 bg-card">
        <Button
          size="sm"
          variant="ghost"
          className="size-7 p-0 shrink-0 text-muted-foreground hover:text-foreground"
          onClick={onBack}
          aria-label={t("back_to_subagents")}
        >
          <ArrowLeft className="size-4" />
        </Button>
        <div className="min-w-0 flex-1 flex flex-col justify-center">
          <span className="text-xs font-semibold truncate text-foreground leading-tight animate-fade-in" title={subagent?.name}>
            {subagent?.name || t("subagent_session")}
          </span>
          <span className="text-[10px] text-muted-foreground truncate leading-normal" title={subagent?.task}>
            {subagent?.task}
          </span>
        </div>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground shrink-0"
          onClick={() => {
            if (chatLayoutMode === "normal") {
              focusBrowserPanel({ mode: "collapsed", tab: "subagents", collapseSidebar: true });
            } else {
              restoreChatLayout();
            }
          }}
          aria-label={chatLayoutMode === "normal" ? t("collapse") : t("expand")}
          title={chatLayoutMode === "normal" ? "Focus panel & collapse chat" : "Restore chat split"}
        >
          {chatLayoutMode === "normal" ? (
            <Maximize2 className="size-3.5" />
          ) : (
            <Minimize2 className="size-3.5" />
          )}
        </Button>
        <StatusBadge status={status} />
      </div>

      {status === "awaiting_permission" && subagent?.pendingPermission ? (
        <div className="mx-4 mt-2 flex items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[10px] text-amber-700 dark:text-amber-400">
          <ShieldAlert className="size-3 shrink-0" />
          <span className="truncate">
            {t("wants_permission")} · {subagent.pendingPermission.target}
          </span>
        </div>
      ) : null}

      {/* Message Canvas */}
      <div 
        ref={scrollRef}
        onScroll={handleScroll}
        className="flex-1 min-h-0 overflow-y-auto px-4"
      >
        {loading && !messages ? (
          <div className="flex h-full flex-col items-center justify-center py-12">
            <Loader2 className="size-5 animate-spin text-brand" />
          </div>
        ) : error && !messages ? (
          <div className="flex h-full flex-col items-center justify-center p-6 text-center gap-2">
            <AlertTriangle className="size-5 text-amber-500" />
            <p className="text-xs text-amber-600 dark:text-amber-400">{error}</p>
            <Button
              size="sm"
              variant="outline"
              className="h-7 gap-1 text-xs"
              onClick={() => void fetchHistory(true)}
            >
              {t("retry")}
            </Button>
          </div>
        ) : uiMessages.length === 0 && !liveContent && !liveThinking && liveToolCalls.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center p-6 text-center text-muted-foreground">
            <Bot className="size-7 text-muted-foreground/30 mb-2 animate-pulse" />
            <p className="text-xs font-medium">{t("initialising_subagent_workspace")}</p>
          </div>
        ) : (
          <div className="space-y-2 py-2">
            {uiMessages.map((msg) => (
              <SubagentMessageRow
                key={msg.id}
                message={msg}
              />
            ))}
            {(liveContent || liveThinking || liveToolCalls.length > 0) && (status === "running" || status === "pending") ? (
              <SubagentMessageRow
                key="sa-live-stream"
                message={buildLiveMessage(
                  liveContent,
                  liveThinking,
                  liveToolCalls,
                  liveCreatedAt || fallbackCreatedAt,
                )}
              />
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}

/* ------------------------------ Message Row ------------------------------ */

const SubagentMessageRow = React.memo(
  function SubagentMessageRowInner({ message }: { message: UIMessage }) {
    const isUser = message.role === "user";

    if (isUser) {
      return (
        <div className="py-1 animate-slide-in">
          <div className="w-full rounded-xl border border-border/50 bg-background/60 px-3 py-2 text-start text-xs text-foreground shadow-2xs [&_p:first-child]:mt-0 [&_p:last-child]:mb-0">
            <MessageRenderer message={message} variant="subagent" />
          </div>
        </div>
      );
    }

    return (
      <div className="py-1 animate-slide-in">
        <div className="prose-xs max-w-none text-xs text-zinc-800 dark:text-zinc-200">
          <MessageRenderer message={message} variant="subagent" />
        </div>
      </div>
    );
  },
);

/* ------------------------------ DTO Mapping ------------------------------ */

/** Fold the token-level and tool-call live draft into a renderable UIMessage. */
function buildLiveMessage(
  content: string,
  thinking: string | undefined,
  partialTools: SubagentPartialToolCall[] = [],
  createdAt = "",
): UIMessage {
  const segments: UIMessage["segments"] = [];
  const liveToolCalls: LiveToolCall[] = partialTools.map((tc) => {
    const rawArgs = tc.arguments ?? "{}";
    let parsedArgs: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(rawArgs);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        parsedArgs = parsed as Record<string, unknown>;
      }
    } catch {}
    return {
      id: tc.id,
      name: tc.name,
      args: rawArgs,
      parsedArgs,
      status: tc.status ?? "running",
    };
  });

  if (thinking) {
    segments.push({
      kind: "thinking",
      id: "sa-live-seg-thinking",
      content: thinking,
    });
  }
  if (content.trim()) {
    segments.push({
      kind: "text",
      id: "sa-live-seg-text",
      content,
    });
  }
  for (const tc of liveToolCalls) {
    segments.push({
      kind: "tool_call",
      id: `sa-live-tc-${tc.id}`,
      toolCallId: tc.id,
    });
  }
  if (segments.length === 0) {
    segments.push({ kind: "text", id: "sa-live-seg-text", content: "" });
  }
  return {
    id: "sa-live-stream",
    role: "assistant",
    content,
    thinking: thinking || undefined,
    createdAt,
    liveToolCalls,
    streaming: true,
    segments,
  };
}

function mapSubagentMessages(messages: SubagentMessage[], fallbackCreatedAt = ""): UIMessage[] {
  const uiMessages: UIMessage[] = [];

  // Group tool messages by toolCallId for easy lookup
  const toolResults = new Map<string, SubagentMessage>();
  for (const msg of messages) {
    if (msg.role === "tool" && msg.toolCallId) {
      toolResults.set(msg.toolCallId, msg);
    }
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === "tool" || msg.role === "system") {
      continue;
    }

    const uiMsg: UIMessage = {
      id: `sa-msg-${i}`,
      role: msg.role === "user" ? "user" : "assistant",
      content: msg.content || "",
      thinking: msg.thinking || undefined,
      createdAt: (msg as { createdAt?: string }).createdAt ?? fallbackCreatedAt,
      liveToolCalls: [],
      segments: [],
    };

    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      uiMsg.liveToolCalls = msg.toolCalls.map((tc) => {
        const resultMsg = toolResults.get(tc.id);
        const rawResult = resultMsg?.content ?? "";
        
        let parsedResult: any = rawResult;
        try {
          parsedResult = JSON.parse(rawResult);
        } catch {}

        return {
          id: tc.id,
          name: tc.name,
          args: tc.arguments,
          parsedArgs: (() => {
            try {
              return JSON.parse(tc.arguments);
            } catch {
              return undefined;
            }
          })(),
          result: parsedResult,
          ok: resultMsg ? !rawResult.startsWith("Tool error:") : undefined,
          status: resultMsg ? "done" : "running",
        };
      });

      // Build chronological segments: thinking -> text content -> tool calls
      if (uiMsg.thinking) {
        uiMsg.segments!.push({
          kind: "thinking",
          id: `sa-seg-think-${i}`,
          content: uiMsg.thinking,
        });
      }
      if (uiMsg.content) {
        uiMsg.segments!.push({
          kind: "text",
          id: `sa-seg-text-${i}`,
          content: uiMsg.content,
        });
      }
      for (const tc of msg.toolCalls) {
        uiMsg.segments!.push({
          kind: "tool_call",
          id: `sa-seg-tc-${tc.id}`,
          toolCallId: tc.id,
        });
      }
    } else {
      if (uiMsg.content) {
        uiMsg.segments!.push({
          kind: "text",
          id: `sa-seg-text-${i}`,
          content: uiMsg.content,
        });
      }
    }

    uiMessages.push(uiMsg);
  }

  return uiMessages;
}

/* ------------------------------ Status Badge ------------------------------ */

function StatusBadge({ status }: { status: string }) {
  const { t } = useTranslation();
  const label = t(status) || status;
  return (
    <span
      className={cn(
        "inline-flex items-center px-2 py-0.5 rounded-full text-[9px] font-mono font-medium tracking-tight uppercase border max-w-[120px] truncate shrink-0 select-none",
        status === "completed" && "bg-brand/10 text-brand border-brand/20",
        status === "failed" && "bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20",
        status === "cancelled" && "bg-zinc-500/10 text-zinc-500 border-zinc-500/20",
        status === "running" && "bg-brand/10 text-brand border-brand/20",
        status === "awaiting_permission" && "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30",
        status === "pending" && "bg-zinc-500/10 text-zinc-500 border-zinc-500/20"
      )}
    >
      {status === "running" && (
        <span className="me-1 size-1.5 rounded-full bg-brand animate-pulse shrink-0" />
      )}
      {status === "awaiting_permission" && (
        <span className="me-1 size-1.5 rounded-full bg-amber-500 animate-pulse shrink-0" />
      )}
      {label}
    </span>
  );
}
