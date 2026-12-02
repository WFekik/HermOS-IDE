"use client";

import * as React from "react";
import {
  Folder,
  FileText,
  HelpCircle,
  Sun,
  Moon,
  Monitor,
  Scissors,
  Terminal,
  Square,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useAppStore } from "@/stores/app-store";
import { useShallow } from "zustand/react/shallow";
import { useThemeToggle } from "@/hooks/use-theme-toggle";
import { cn } from "@/lib/utils";
import { AGENT_MODES } from "@/lib/agent-modes";
import { lookupContextWindow } from "@/lib/model-context-windows";
import { resolveEffectiveMaxInputBudget } from "@/lib/ai/context-budget";
import { aggregateMessageStats, type MessageStats } from "@/lib/message-stats";
import type { ProviderId } from "@/lib/types";
import { formatModelDisplayName } from "@/components/ide/model-selector";
import { ProviderLogo } from "@/components/brand/provider-logo";
import { useTranslation } from "@/hooks/use-translation";
import { tOr } from "@/lib/i18n";

export function StatusBar() {
  const { t, language } = useTranslation();
  const isStreaming = useAppStore((s) => s.isStreaming);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const composerMode = useAppStore((s) => s.composerMode);
  const setComposerMode = useAppStore((s) => s.setComposerMode);
  const selectedProvider = useAppStore((s) => s.selectedProvider);
  const selectedModel = useAppStore((s) => s.selectedModel);
  const providers = useAppStore((s) => s.providers);
  const providerKeys = useAppStore((s) => s.providerKeys);
  const runtimeContextWindows = useAppStore((s) => s.runtimeContextWindows);
  const activeRuntimeContext = useAppStore((s) =>
    s.activeConversationId
      ? (s.activeRuntimeContextByConversation[s.activeConversationId] ?? null)
      : null,
  );
  const isCompacting = useAppStore((s) =>
    Boolean(s.activeConversationId && s.compactionByConversation[s.activeConversationId]?.active),
  );
  const editorCursor = useAppStore((s) => s.editorCursor);
  const setRightPanelTab = useAppStore((s) => s.setRightPanelTab);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const toggleShortcutsOpen = useAppStore((s) => s.toggleShortcutsOpen);
  const contextTrimmed = useAppStore((s) => s.contextTrimmed);
  const setContextTrimmed = useAppStore((s) => s.setContextTrimmed);

  const { theme, cycle } = useThemeToggle();

  // Mounted gate (same as TopBar): the provider initializes from
  // localStorage on first client render while SSR renders "system".
  // Rendering stored-theme content unmounted would mismatch SSR HTML.
  const [mounted, setMounted] = React.useState(false);
  React.useEffect(() => {
    setMounted(true);
    return () => setMounted(false);
  }, []);

  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  // The active file tab (open file) from the store — mirrors the editor.
  const activeFile = useAppStore((s) => s.activeFileTab);

  // Grounded Context — every number here is either provider-measured usage
  // or a persisted measured value, never a hidden heuristic estimate. While
  // a run streams, the executor also pushes live BPE estimates (flagged
  // `estimated`) so the ring moves in real time even for providers that
  // don't report usage; the selector returns only primitives so `useShallow`
  // keeps this stable across streaming flushes that replace `messages`
  // without changing totals.
  const statsCacheRef = React.useRef<{
    messagesRef: unknown;
    convId: string | null;
    len: number;
    streamingId: string | null;
    lastUsageKey: string;
    selectedProvider: string;
    selectedModel: string;
    providers: unknown;
    stats: MessageStats;
  } | null>(null);

  const {
    tokensIn,
    tokensOut,
    totalTokens,
    lastPromptTokens,
    lastPromptTokensEstimated,
    cacheReadsTotal,
    cacheWritesTotal,
    costValue,
    costUnknown,
  } = useAppStore(
    useShallow(
      React.useCallback((s) => {
        const cache = statsCacheRef.current;
        if (
          cache &&
          cache.messagesRef === s.messages &&
          cache.selectedProvider === s.selectedProvider &&
          cache.selectedModel === s.selectedModel &&
          cache.providers === s.providers
        ) {
          return cache.stats;
        }
        const lastMsg = s.messages[s.messages.length - 1];
        const lastUsageKey = lastMsg
          ? `${lastMsg.id}:${lastMsg.tokensIn ?? ""}:${lastMsg.tokensOut ?? ""}:${lastMsg.promptTokens ?? ""}:${lastMsg.promptTokensEstimated ? 1 : 0}:${lastMsg.cacheReads ?? ""}:${lastMsg.cacheWrites ?? ""}:${lastMsg.provider ?? ""}:${lastMsg.model ?? ""}`
          : "";
        if (
          cache &&
          s.isStreaming &&
          s.streamingMessageId &&
          cache.convId === s.activeConversationId &&
          cache.len === s.messages.length &&
          cache.streamingId === s.streamingMessageId &&
          lastMsg?.id === s.streamingMessageId &&
          cache.lastUsageKey === lastUsageKey &&
          cache.selectedProvider === s.selectedProvider &&
          cache.selectedModel === s.selectedModel &&
          cache.providers === s.providers
        ) {
          return cache.stats;
        }
        const stats = aggregateMessageStats(
          s.messages,
          s.selectedProvider,
          s.selectedModel,
          s.providers,
        );
        statsCacheRef.current = {
          messagesRef: s.messages,
          convId: s.activeConversationId,
          len: s.messages.length,
          streamingId: s.streamingMessageId,
          lastUsageKey,
          selectedProvider: s.selectedProvider,
          selectedModel: s.selectedModel,
          providers: s.providers,
          stats,
        };
        return stats;
      }, []),
    ),
  );
  const cost = { value: costValue, unknown: costUnknown };

  const cycleComposerMode = React.useCallback(() => {
    const idx = AGENT_MODES.findIndex((m) => m.value === composerMode);
    const next = AGENT_MODES[(idx + 1) % AGENT_MODES.length];
    if (next) setComposerMode(next.value);
  }, [composerMode, setComposerMode]);

  // Context window: resolve from live runtime usage telemetry first, then
  // server-reconciled provider catalog / key config, then model ID suffix.
  // Never fall back to a hardcoded 4096 limit when unknown.
  const { contextWindow, maxInputTokens } = React.useMemo(() => {
    if (
      activeRuntimeContext &&
      activeRuntimeContext.provider === selectedProvider &&
      (selectedModel === "auto" || activeRuntimeContext.model === selectedModel)
    ) {
      return {
        contextWindow: activeRuntimeContext.contextWindow,
        maxInputTokens: activeRuntimeContext.maxInputTokens,
      };
    }

    const provider = providers.find((p) => p.id === selectedProvider);
    const concreteModel =
      selectedModel && selectedModel !== "auto"
        ? selectedModel
        : (provider?.models.find((m) => m.id !== "auto" && m.enabled !== false)?.id ??
          provider?.models.find((m) => m.id !== "auto")?.id);

    if (!concreteModel) {
      return {
        contextWindow: undefined as number | undefined,
        maxInputTokens: undefined as number | undefined,
      };
    }

    const runtimeEntry = runtimeContextWindows[`${selectedProvider}:${concreteModel}`];
    if (runtimeEntry && runtimeEntry.contextWindow > 0) {
      return {
        contextWindow: runtimeEntry.contextWindow,
        maxInputTokens: runtimeEntry.maxInputTokens,
      };
    }

    const modelInfo = provider?.models.find((m) => m.id === concreteModel);
    const keyCfg = providerKeys
      .find((k) => k.provider === selectedProvider)
      ?.modelsConfig?.find((m) => m.id === concreteModel);

    const serverCap = modelInfo?.serverContextWindow;
    let cw: number | undefined;
    if (typeof serverCap === "number" && serverCap > 0) {
      cw =
        keyCfg?.contextWindowSource === "user" && typeof keyCfg.contextWindow === "number"
          ? Math.min(keyCfg.contextWindow, serverCap)
          : (modelInfo?.contextWindow ?? serverCap);
      cw = Math.min(cw, serverCap);
    } else {
      cw =
        modelInfo?.contextWindow ??
        keyCfg?.contextWindow ??
        lookupContextWindow(concreteModel);
    }

    return {
      contextWindow: cw,
      maxInputTokens: undefined as number | undefined,
    };
  }, [
    activeRuntimeContext,
    providers,
    providerKeys,
    runtimeContextWindows,
    selectedProvider,
    selectedModel,
  ]);

  const currentProvider = providers.find((p) => p.id === selectedProvider);
  const providerLabel = currentProvider?.name ?? selectedProvider;
  const modelLabel = selectedModel ? formatModelDisplayName(selectedModel, t) : "—";

  const ThemeIcon = !mounted ? Monitor : theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;
  const themeLabel = !mounted
    ? t("status_theme_system")
    : theme === "light"
      ? t("status_theme_light")
      : theme === "dark"
        ? t("status_theme_dark")
        : t("status_theme_system");

  const fmtTokens = fmtTokensFn;

  const fmtCost = (c: { value: number; unknown: boolean }) => {
    if (c.unknown) return "$?";
    if (c.value === 0) return "$0.00";
    if (c.value < 0.01) return `$${c.value.toFixed(4)}`;
    if (c.value < 1) return `$${c.value.toFixed(3)}`;
    return `$${c.value.toFixed(2)}`;
  };

  const costStr = fmtCost(cost);
  const costColorClass =
    cost.unknown
      ? "text-muted-foreground"
      : cost.value < 0.01
        ? "text-brand"
        : cost.value <= 0.1
          ? "text-amber-600 dark:text-amber-500"
          : "text-foreground/80";

  // Context ring value: the live per-iteration reading (last execution's
  // prompt tokens — measured when the provider reports usage, else the
  // executor's flagged estimate) wins over the one-shot post-trim snapshot
  // from `context_trimmed`. The snapshot is only a fallback before the
  // first per-iteration reading of a run exists, so the ring keeps growing
  // with the actual context instead of freezing at the trim value.
  const livePromptTokens = lastPromptTokens > 0 ? lastPromptTokens : null;
  const ringUsed = livePromptTokens ?? contextTrimmed?.activePromptTokens ?? null;
  // The post-trim snapshot is always a BPE estimate (the executor has no
  // measured reading for it), so the fallback path must carry the "~" mark.
  const ringEstimated = livePromptTokens !== null ? lastPromptTokensEstimated : ringUsed !== null;

  return (
    <footer
      className="h-6 shrink-0 flex items-stretch border-t bg-background px-2 text-[11px] font-mono text-muted-foreground select-none"
      role="contentinfo"
      aria-label={t("status_bar")}
    >
      {/* Left group */}
      <div className="flex items-center gap-1.5 min-w-0">
        <StatusBarItem
          onClick={() => setRightPanelTab("files")}
          tooltip={activeWorkspace ? t("status_workspace_tooltip", { name: activeWorkspace.name }) : t("status_no_workspace_open")}
        >
          <Folder className={cn("size-3", activeWorkspace ? "text-brand" : "text-muted-foreground")} />
          <span className="max-w-[140px] truncate text-foreground/80">
            {activeWorkspace ? activeWorkspace.name : t("status_no_workspace")}
          </span>
        </StatusBarItem>

        {activeFile && (
          <>
            <Separator orientation="vertical" className="h-3 hidden lg:block" />
            <StatusBarItem
              onClick={() => setRightPanelTab("files")}
              tooltip={t("status_open_file_tooltip", { file: activeFile })}
              className="hidden lg:flex"
            >
              <FileText className="size-3 text-muted-foreground" />
              <span className="max-w-[220px] truncate text-foreground/80">{activeFile}</span>
            </StatusBarItem>
            {editorCursor && (
              <>
                <Separator orientation="vertical" className="h-3 hidden lg:block" />
                <StatusBarItem
                  onClick={() => {
                    setRightPanelTab("files");
                    if (typeof window !== "undefined") {
                      window.dispatchEvent(new CustomEvent("hermos:go-to-line"));
                    }
                  }}
                  tooltip={t("cmd_go_to_line")}
                  className="hidden lg:flex"
                >
                  <span className="tabular-nums text-foreground/80">
                    {t("status_line_col", { line: editorCursor.line, col: editorCursor.col })}
                  </span>
                </StatusBarItem>
              </>
            )}
          </>
        )}

        <Separator orientation="vertical" className="h-3 hidden lg:block" />
        <StatusBarItem
          onClick={cycleComposerMode}
          tooltip={t("status_agent_mode_tooltip", { mode: t(composerMode) || composerMode })}
          className="hidden lg:flex"
        >
          <span className="capitalize text-foreground/80">{t(composerMode) || composerMode}</span>
        </StatusBarItem>

        {contextTrimmed && (
          <>
            <Separator orientation="vertical" className="h-3" />
            <ContextTrimmedBadge
              dropped={contextTrimmed.dropped}
              keptTokens={contextTrimmed.keptTokens}
              onDismiss={() => setContextTrimmed(null)}
            />
          </>
        )}
      </div>

      {/* Center group */}
      <div className="flex-1 flex items-center justify-center min-w-0">
        {isCompacting ? (
          <div className="flex items-center gap-1.5 text-brand">
            <StreamingDots />
            <span>{tOr("compacting_context", "Compacting context…", language)}</span>
          </div>
        ) : isStreaming ? (
          <div className="flex items-center gap-1.5 text-brand">
            <StreamingDots />
            <span>{t("status_agent_working")}</span>
          </div>
        ) : activeConversationId ? (
          <span className="text-muted-foreground/70">{t("status_ready")}</span>
        ) : (
          <span className="text-muted-foreground/70">{t("status_no_conversation")}</span>
        )}
      </div>

      {/* Right group */}
      <div className="flex items-center gap-1.5 min-w-0">
        <BackgroundCommandsSlot mounted={mounted} />
        <StatusBarItem
          onClick={() => {
            setSettingsTab("providers");
            setSettingsOpen(true);
          }}
          tooltip={t("status_provider_model_tooltip", { provider: providerLabel, model: modelLabel })}
        >
          <ProviderLogo providerId={selectedProvider} modelId={selectedModel} size={14} />
          <span className="text-brand">{providerLabel}</span>
          <span className="text-muted-foreground/60">·</span>
          <span className="text-foreground/80 max-w-[160px] truncate">{modelLabel}</span>
        </StatusBarItem>

        <Separator orientation="vertical" className="h-3 hidden lg:block" />
        <StatusBarItem
          tooltip={
            cost.unknown
              ? t("status_tokens_cost_unknown", { in: fmtTokens(tokensIn), out: fmtTokens(tokensOut) })
              : t("status_tokens_cost", { in: fmtTokens(tokensIn), out: fmtTokens(tokensOut), total: fmtTokens(totalTokens), cost: costStr })
          }
          className="hidden lg:flex"
        >
          <span className="text-muted-foreground">Σ</span>
          <span className="text-foreground/80">{t("status_tokens_short", { tokens: fmtTokens(totalTokens) })}</span>
          <span className="text-muted-foreground/60">·</span>
          <span className={costColorClass}>{costStr}</span>
        </StatusBarItem>

        {(contextWindow || ringUsed !== null || totalTokens > 0 || selectedModel) && (
          <>
            <Separator orientation="vertical" className="h-3 hidden lg:block" />
            <ContextCircle
              used={ringUsed}
              max={
                contextWindow || maxInputTokens
                  ? resolveEffectiveMaxInputBudget({ contextWindow, maxInputTokens })
                  : undefined
              }
              rawContextWindow={contextWindow}
              promptTokens={ringUsed ?? 0}
              completionTokens={tokensOut}
              cacheReads={cacheReadsTotal}
              cacheWrites={cacheWritesTotal}
              estimated={ringEstimated}
            />
          </>
        )}

        <Separator orientation="vertical" className="h-3 hidden lg:block" />
        <StatusBarItem
          onClick={cycle}
          tooltip={t("status_theme_tooltip", { theme: themeLabel })}
          className="hidden lg:flex"
        >
          <ThemeIcon className="size-3" />
          <span className="capitalize">{themeLabel}</span>
        </StatusBarItem>

        <Separator orientation="vertical" className="h-3" />
        <StatusBarItem
          onClick={toggleShortcutsOpen}
          tooltip={t("status_keyboard_shortcuts_tooltip")}
        >
          <HelpCircle className="size-3" />
        </StatusBarItem>
      </div>
    </footer>
  );
}

/**
 * Three dots bouncing in sequence — used as the live "Agent
 * working" streaming indicator in the center of the status bar.
 */
function StreamingDots() {
  const { t } = useTranslation();
  return (
    <div
      className="flex items-center gap-[3px]"
      role="status"
      aria-label={t("status_agent_working")}
    >
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          className="size-1 rounded-full bg-brand hermos-dot-wave"
          style={{ animationDelay: `${i * 0.18}s` }}
        />
      ))}
    </div>
  );
}

interface StatusBarItemProps {
  children: React.ReactNode;
  onClick?: () => void;
  tooltip?: string;
  className?: string;
}

function StatusBarItem({
  children,
  onClick,
  tooltip,
  className,
}: StatusBarItemProps) {
  const content = onClick ? (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex items-center gap-1.5 px-1.5 py-0.5 rounded transition-colors hover:bg-accent/70 hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        className,
      )}
    >
      {children}
    </button>
  ) : (
    <div className={cn("flex items-center gap-1.5 px-1 py-0.5", className)}>
      {children}
    </div>
  );

  if (!tooltip) return content;

  return (
    <Tooltip>
      <TooltipTrigger asChild>{content}</TooltipTrigger>
      <TooltipContent side="top" className="text-[11px] font-mono whitespace-pre-line max-w-[320px]">
        {tooltip}
      </TooltipContent>
    </Tooltip>
  );
}

function formatBgElapsed(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m ${rem}s`;
}

const BackgroundCommandsSlot = React.memo(function BackgroundCommandsSlot({
  mounted,
}: {
  mounted: boolean;
}) {
  const backgroundCommands = useAppStore((s) => s.backgroundCommands);
  const fetchBackgroundCommands = useAppStore((s) => s.fetchBackgroundCommands);
  const stopBackgroundCommand = useAppStore((s) => s.stopBackgroundCommand);
  const stopAllBackgroundCommands = useAppStore((s) => s.stopAllBackgroundCommands);
  const clearRecentBackgroundCommands = useAppStore((s) => s.clearRecentBackgroundCommands);
  const bgToolCacheRef = React.useRef<{
    convId: string | null;
    len: number;
    streamingId: string | null;
    streamingToolCalls: unknown;
    recentCompleted: unknown;
    result: boolean;
  } | null>(null);
  const hasUnreconciledBgTool = useAppStore(
    React.useCallback((s) => {
      if (s.backgroundCommands.running.length > 0) return false;
      const lastMsg = s.messages[s.messages.length - 1];
      const cache = bgToolCacheRef.current;
      if (
        cache &&
        s.isStreaming &&
        s.streamingMessageId &&
        cache.convId === s.activeConversationId &&
        cache.len === s.messages.length &&
        cache.streamingId === s.streamingMessageId &&
        lastMsg?.id === s.streamingMessageId &&
        lastMsg?.liveToolCalls === cache.streamingToolCalls &&
        cache.recentCompleted === s.backgroundCommands.recentCompleted
      ) {
        return cache.result;
      }
      const found = s.messages.some((m) =>
        m.liveToolCalls?.some(
          (tc) =>
            tc.result !== undefined &&
            typeof tc.result === "object" &&
            tc.result !== null &&
            ((tc.result as { running?: boolean }).running === true ||
              (tc.result as { status?: string }).status === "running") &&
            typeof (tc.result as { commandId?: unknown }).commandId === "string",
        ),
      );
      bgToolCacheRef.current = {
        convId: s.activeConversationId,
        len: s.messages.length,
        streamingId: s.streamingMessageId,
        streamingToolCalls: lastMsg?.id === s.streamingMessageId ? lastMsg?.liveToolCalls : undefined,
        recentCompleted: s.backgroundCommands.recentCompleted,
        result: found,
      };
      return found;
    }, []),
  );

  // Poll /api/workspace/commands only while background commands are active or
  // an unreconciled background tool card exists; idle tabs consume 0% CPU.
  const shouldPollBg = mounted && (backgroundCommands.running.length > 0 || hasUnreconciledBgTool);
  React.useEffect(() => {
    if (!shouldPollBg) return;
    void fetchBackgroundCommands();
    const id = window.setInterval(() => {
      void fetchBackgroundCommands();
    }, 2500);
    return () => window.clearInterval(id);
  }, [shouldPollBg, fetchBackgroundCommands]);

  if (backgroundCommands.running.length === 0 && backgroundCommands.recentCompleted.length === 0) {
    return null;
  }

  return (
    <>
      <BackgroundCommandsIndicator
        running={backgroundCommands.running}
        recentCompleted={backgroundCommands.recentCompleted}
        onStop={(cmdId, convId) => void stopBackgroundCommand(cmdId, convId)}
        onStopAll={() => void stopAllBackgroundCommands()}
        onClearRecent={() => void clearRecentBackgroundCommands()}
      />
      <Separator orientation="vertical" className="h-3" />
    </>
  );
});

function BackgroundCommandsIndicator({
  running,
  recentCompleted,
  onStop,
  onStopAll,
  onClearRecent,
}: {
  running: import("@/lib/types").BackgroundCommandStatusItem[];
  recentCompleted: import("@/lib/types").BackgroundCommandStatusItem[];
  onStop: (commandId: string, conversationId: string) => void;
  onStopAll: () => void;
  onClearRecent: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  const [now, setNow] = React.useState(() => Date.now());

  React.useEffect(() => {
    if (!open || running.length === 0) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [open, running.length]);

  const countLabel = running.length > 0
    ? t("bg_commands_running_count", { count: running.length })
    : t("bg_commands_recent_count", { count: recentCompleted.length });

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              data-testid="bg-commands-trigger"
              aria-label={t("bg_commands_trigger_aria", { label: countLabel })}
              className={cn(
                "flex items-center gap-1.5 px-1.5 py-0.5 rounded transition-colors",
                "hover:bg-accent/70 hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                running.length > 0 ? "text-emerald-600 dark:text-emerald-400 font-medium" : "text-muted-foreground",
              )}
            >
              <span
                className={cn(
                  "size-1.5 rounded-full shrink-0",
                  running.length > 0 ? "bg-emerald-500 animate-pulse" : "bg-muted-foreground/60",
                )}
              />
              <Terminal className="size-3 shrink-0" />
              <span>{countLabel}</span>
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" className="text-[11px] font-mono">
          {t("bg_commands_title")}
        </TooltipContent>
      </Tooltip>
      <PopoverContent side="top" align="end" className="w-80 p-0 text-xs">
        <div className="flex items-center gap-2 border-b px-3 py-2">
          <Terminal className="size-3.5 text-brand shrink-0" />
          <span className="font-semibold">{t("bg_commands_title")}</span>
          <div className="ms-auto flex items-center gap-1">
            {running.length > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground hover:bg-accent"
                onClick={onStopAll}
              >
                {t("bg_commands_stop_all")}
              </Button>
            )}
            {recentCompleted.length > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-[11px] text-muted-foreground"
                onClick={onClearRecent}
              >
                {t("clear")}
              </Button>
            )}
          </div>
        </div>

        <div className="max-h-72 overflow-y-auto divide-y">
          {running.length > 0 && (
            <div className="p-2 space-y-1.5">
              <div className="px-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                {t("bg_commands_running_header", { count: running.length })}
              </div>
              {running.map((cmd) => {
                const liveElapsed = cmd.startedAt > 0 ? Math.max(cmd.elapsedMs, now - cmd.startedAt) : cmd.elapsedMs;
                return (
                  <div
                    key={cmd.commandId}
                    className="flex items-center gap-2 rounded-md border border-border/50 bg-muted/30 px-2 py-1.5"
                  >
                    <span className="size-1.5 rounded-full bg-emerald-500 animate-pulse shrink-0" />
                    <div className="min-w-0 flex-1">
                      <div className="font-mono text-[11px] truncate text-foreground" title={cmd.command}>
                        {cmd.command}
                      </div>
                      <div className="text-[10px] text-muted-foreground tabular-nums">
                        {formatBgElapsed(liveElapsed)}
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={t("bg_commands_stop_aria", { command: cmd.command })}
                      className="h-6 px-2 text-[10px] font-mono border border-border/60 bg-background/80 text-foreground/85 hover:bg-accent hover:text-foreground shrink-0"
                      onClick={() => onStop(cmd.commandId, cmd.conversationId)}
                    >
                      <Square className="size-2.5 fill-current me-1" />
                      {t("stop")}
                    </Button>
                  </div>
                );
              })}
            </div>
          )}

          {recentCompleted.length > 0 && (
            <div className="p-2 space-y-1.5">
              <div className="px-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                {t("bg_commands_recent_header", { count: recentCompleted.length })}
              </div>
              {recentCompleted.map((cmd) => {
                const badgeClass =
                  cmd.status === "completed"
                    ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20"
                    : cmd.status === "failed"
                      ? "bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/20"
                      : "bg-muted text-muted-foreground border-border/50";
                const statusLabel =
                  cmd.status === "completed"
                    ? t("bg_cmd_completed")
                    : cmd.status === "failed"
                      ? t("bg_cmd_failed")
                      : t("bg_cmd_stopped");
                return (
                  <div
                    key={cmd.commandId}
                    className="flex items-center gap-2 rounded-md px-2 py-1 text-[11px]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-mono truncate text-foreground/85" title={cmd.command}>
                        {cmd.command}
                      </div>
                      {typeof cmd.exitCode === "number" && (
                        <div className="text-[10px] text-muted-foreground font-mono">
                          {t("exit_code", { code: cmd.exitCode })}
                        </div>
                      )}
                    </div>
                    <Badge variant="outline" className={cn("text-[9px] h-4 font-mono shrink-0", badgeClass)}>
                      {statusLabel}
                    </Badge>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function ContextTrimmedBadge({
  dropped,
  keptTokens,
  onDismiss,
}: {
  dropped: number;
  keptTokens: number;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              className={cn(
                "flex items-center gap-1.5 px-1.5 py-0.5 rounded transition-colors",
                "text-amber-600 dark:text-amber-400 font-medium",
                "hover:bg-accent/70 hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
              )}
              aria-label={t("context_trimmed_aria", { dropped, s: dropped === 1 ? "" : "s" })}
            >
              <Scissors className="size-3 text-amber-600 dark:text-amber-400" />
              <span>
                {t("context_trimmed_label", {
                  dropped,
                  s: dropped === 1 ? "" : "s",
                  tokens: keptTokens > 0 ? `${(keptTokens / 1000).toFixed(0)}k` : "0",
                })}
              </span>
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" className="text-[11px] font-mono">
          {t("context_trimmed_tooltip")}
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        side="top"
        align="start"
        className="w-80 text-xs font-mono space-y-2 p-3"
      >
        <div className="flex items-start gap-2">
          <Scissors className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-500" />
          <div className="space-y-1.5">
            <p className="font-medium text-foreground">
              {t("context_trimmed_title")}
            </p>
            <p className="text-muted-foreground leading-relaxed">
              {t("context_trimmed_desc", { dropped, s: dropped === 1 ? "" : "s" })}
            </p>
            <p className="text-muted-foreground/80 font-mono text-[10px]">
              {t("context_trimmed_kept", { tokens: keptTokens.toLocaleString() })}
            </p>
            <div className="flex justify-end pt-1">
              <Button
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-[11px]"
                onClick={() => {
                  setOpen(false);
                  onDismiss();
                }}
              >
                {t("dismiss")}
              </Button>
            </div>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export type { ProviderId };
const fmtTokensFn = (n: number) => {
  if (n === 0) return "0";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
};

function getContextCircleColor(pct: number): string {
  if (pct < 0.5) {
    return "var(--success)";
  } else if (pct < 0.8) {
    return "oklch(70% 0.18 90)";
  } else {
    return "var(--destructive)";
  }
}

interface ContextCircleProps {
  /** Provider-measured input tokens of the last request, or null when unknown.
   *  When no measurement exists the caller may pass the last post-trim value
   *  as a fallback so the ring reflects the best known context state. */
  used: number | null;
  /** Effective input budget (resolveEffectiveMaxInputBudget). */
  max?: number;
  /** Raw model context window limit before input reserve margin. */
  rawContextWindow?: number;
  promptTokens: number;
  completionTokens: number;
  cacheReads: number;
  cacheWrites: number;
  /** True when `used` comes from the executor's live estimate, not provider
   *  usage. The unfilled remainder renders as a faint dashed band and the
   *  tooltip/popover add a "~" marker, so estimates are never mistaken for
   *  measured readings. */
  estimated?: boolean;
}

/**
 * Grounded context indicator. Mirrors Cline's behavior: when no provider
 * measured usage is available we render the ring fed by the executor's
 * live pre-stream estimates. The progress arc is always drawn solid so the
 * fill level stays readable; estimates are signaled by a faint dashed
 * remainder band plus the "~" markers in the tooltip/popover, so an
 * estimate is never mistaken for an unlabeled measured value.
 */
function ContextCircle({
  used,
  max,
  rawContextWindow,
  promptTokens,
  completionTokens,
  cacheReads,
  cacheWrites,
  estimated,
}: ContextCircleProps) {
  const { t } = useTranslation();
  const remaining = max && used != null ? Math.max(0, max - used) : undefined;
  const measured = used != null && used > 0;
  const pct = measured && max && max > 0 ? Math.min(used! / max, 1) : 0;
  const radius = 5;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - pct);
  const fillColor = getContextCircleColor(pct);
  const displayLimit = max ?? rawContextWindow;

  const title = measured && max
    ? t("usage_reported_budget", {
        est: estimated ? "~" : "",
        used: fmtTokensFn(used!),
        max: fmtTokensFn(max),
        pct: (pct * 100).toFixed(0),
        estSuffix: estimated ? t("usage_estimated_suffix") : "",
      })
    : displayLimit
      ? `${t("context_window")}: ${fmtTokensFn(displayLimit)}`
      : t("usage_not_reported_provider");

  const detail = (
    <div className="w-64 space-y-1.5 text-xs font-mono">
      <div className="flex items-center justify-between text-foreground">
        <span className="text-muted-foreground">{t("context_window")}</span>
        <span>
          {measured && used != null
            ? `${estimated ? "~" : ""}${fmtTokensFn(used)} / ${displayLimit ? fmtTokensFn(displayLimit) : "?"}`
            : displayLimit
              ? `0 / ${fmtTokensFn(displayLimit)}`
              : "—"}{" "}
          {remaining !== undefined ? t("context_left", { remaining: fmtTokensFn(remaining) }) : ""}
        </span>
      </div>
      {rawContextWindow && max && rawContextWindow !== max && (
        <div className="flex items-center justify-between text-[10px] text-muted-foreground">
          <span>Model context limit</span>
          <span>{fmtTokensFn(rawContextWindow)}</span>
        </div>
      )}
      <Separator className="bg-border/60" />
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-1 text-muted-foreground">
          <span aria-hidden className="text-[10px]">↑</span> {t("prompt_tokens")}
        </span>
        <span>{promptTokens > 0 ? `${estimated ? "~" : ""}${fmtTokensFn(promptTokens)}` : t("not_reported")}</span>
      </div>
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-1 text-muted-foreground">
          <span aria-hidden className="text-[10px]">↓</span> {t("completion_tokens")}
        </span>
        <span>{fmtTokensFn(completionTokens)}</span>
      </div>
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-1 text-muted-foreground">
          <span aria-hidden className="text-[10px]">←</span> {t("cache_read")}
        </span>
        <span>{cacheReads > 0 ? fmtTokensFn(cacheReads) : "0"}</span>
      </div>
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-1 text-muted-foreground">
          <span aria-hidden className="text-[10px]">→</span> {t("cache_write")}
        </span>
        <span>{cacheWrites > 0 ? fmtTokensFn(cacheWrites) : "0"}</span>
      </div>
      {estimated && (
        <p className="pt-1 text-[10px] text-muted-foreground/70">
          {t("usage_reading_live_estimate")}
        </p>
      )}
      {!measured && (
        <p className="pt-1 text-[10px] text-muted-foreground/70">
          {t("usage_not_reported_empty")}
        </p>
      )}
    </div>
  );

  const trigger = (
    <span
      className="relative inline-flex items-center"
      role="img"
      aria-label={title}
    >
      <svg width="14" height="14" viewBox="0 0 14 14" className="size-3.5">
        <circle
          cx="7"
          cy="7"
          r={radius}
          fill="none"
          className="stroke-muted-foreground/20"
          strokeWidth="1.5"
        />
        {measured && (
          <>
            {/* Faint dashed underlay: only visible in the unfilled remainder
                when the reading is estimated, so the ring keeps signaling
                "estimate" without hiding the progress arc. */}
            {estimated && (
              <circle
                cx="7"
                cy="7"
                r={radius}
                fill="none"
                className="stroke-muted-foreground/25"
                strokeWidth="1.5"
                strokeDasharray="2 1.8"
                strokeLinecap="round"
              />
            )}
            {/* Solid progress arc: dasharray = full circumference with the
                dashoffset trimming the arc to `pct`, so the fill level is
                always visible (a repeating dash pattern would paint the
                same marks at 10% and 90% and lose the progress readout). */}
            <circle
              cx="7"
              cy="7"
              r={radius}
              fill="none"
              strokeWidth="1.5"
              strokeDasharray={circumference}
              strokeDashoffset={pct < 1 ? offset : 0}
              transform="rotate(-90 7 7)"
              strokeLinecap="round"
              style={{ stroke: fillColor, opacity: estimated ? 0.7 : 0.85 }}
            />
          </>
        )}
      </svg>
    </span>
  );

  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              data-testid="context-window-trigger"
              className="flex items-center gap-1.5 px-1 py-0.5 rounded transition-colors hover:bg-accent/70"
              aria-label={title}
            >
              {trigger}
              {measured && displayLimit ? (
                <span className="hidden md:inline tabular-nums text-[10px] text-foreground/80">
                  {estimated ? "~" : ""}
                  {fmtTokensFn(used!)}/{fmtTokensFn(displayLimit)}
                </span>
              ) : displayLimit ? (
                <span className="hidden md:inline tabular-nums text-[10px] text-muted-foreground">
                  {fmtTokensFn(displayLimit)}
                </span>
              ) : null}
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" className="text-[11px] font-mono whitespace-pre-line max-w-[320px]">
          {title}
        </TooltipContent>
      </Tooltip>
      <PopoverContent side="top" align="end" className="w-72 p-3 text-xs font-mono">
        {detail}
      </PopoverContent>
    </Popover>
  );
}
