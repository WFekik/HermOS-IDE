"use client";

import * as React from "react";
import {
  Moon,
  Sun,
  Monitor,
  Settings as SettingsIcon,
  PanelRightOpen,
  PanelRightClose,
  PanelLeftOpen,
  PanelLeftClose,
  Search,
  GitBranch,
  Check,
  Bot,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { HermOSLogo } from "@/components/brand/hermos-logo";
import { ChatExportButton } from "@/components/ide/chat-export-button";
import { ComputerUseButton } from "@/components/ide/computer-use-button";
import { UpdateButton } from "@/components/ide/update-button";
import { WindowControls } from "@/components/ide/window-controls";
import { useAppStore, isPendingConversationId } from "@/stores/app-store";
import { useThemeToggle } from "@/hooks/use-theme-toggle";
import { useTranslation } from "@/hooks/use-translation";
import { isTauri } from "@/lib/tauri";
import { isMacPlatform } from "@/lib/platform";
import { displayConversationTitle } from "@/lib/conversation-title";

interface TopBarProps {
  onToggleSidebar: () => void;
  sidebarCollapsed: boolean;
  onToggleRight: () => void;
  rightCollapsed: boolean;
}

export function TopBar({
  onToggleSidebar,
  sidebarCollapsed,
  onToggleRight,
  rightCollapsed,
}: TopBarProps) {
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const setCommandOpen = useAppStore((s) => s.setCommandOpen);
  const setRightPanelTab = useAppStore((s) => s.setRightPanelTab);
  const gitStatus = useAppStore((s) => s.gitStatus);
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const refreshGitStatus = useAppStore((s) => s.refreshGitStatus);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const conversations = useAppStore((s) => s.conversations);
  const pendingConversations = useAppStore((s) => s.pendingConversations);
  const streamingByConv = useAppStore((s) => s.streamingStateByConversation);
  const selectConversation = useAppStore((s) => s.selectConversation);

  const activeConversation = activeConversationId
    ? conversations.find((c) => c.id === activeConversationId)
    : null;

  // Background running session (not currently active)
  const bgRunningEntry = Object.entries(streamingByConv).find(
    ([id, st]) => id !== activeConversationId && st?.isStreaming,
  );
  const bgRunningId = bgRunningEntry?.[0];
  const bgRunningSession = bgRunningId
    ? conversations.find((c) => c.id === bgRunningId) ||
      pendingConversations.find((p) => p.id === bgRunningId)
    : null;

  const { theme, cycle } = useThemeToggle();
  const { t } = useTranslation();

  // Mounted gate: the theme provider initializes from localStorage on the
  // first client render while SSR always renders "system". Rendering the
  // theme icon/label from the unmounted value would mismatch SSR HTML
  // (React hydration error). Render the neutral fallback until mounted —
  // classes/variables are already correct pre-paint via the anti-FOUC
  // script, so nothing visually changes, only the icon/label swap in.
  const [mounted, setMounted] = React.useState(false);
  React.useEffect(() => {
    setMounted(true);
    return () => setMounted(false);
  }, []);

  // Poll git status when the active workspace is a git repo. Refetch
  // on workspace change + every 30s (light). Cleared when the
  // workspace switches so the indicator never shows a stale branch.
  React.useEffect(() => {
    if (!activeWorkspace) return;
    void refreshGitStatus();
    const id = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void refreshGitStatus();
    }, 30_000);
    return () => window.clearInterval(id);
  }, [activeWorkspace?.id, refreshGitStatus]);

  const ThemeIcon = !mounted ? Monitor : theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;
  const themeLabel = !mounted
    ? t("theme_system")
    : theme === "light"
      ? t("theme_light")
      : theme === "dark"
        ? t("theme_dark")
        : t("theme_system");

  // Git indicator summary — derived from the store's gitStatus. Counts
  // are split into "unstaged/untracked" (amber) and "staged" (emerald)
  // so the user can see at a glance whether they have anything ready
  // to commit. Hidden entirely when the workspace isn't a git repo
  // (cleaner than showing "not a repo").
  const isRepo = !!gitStatus?.isRepo;
  const unstagedCount = isRepo
    ? (gitStatus?.modified?.length ?? 0) + (gitStatus?.untracked?.length ?? 0)
    : 0;
  const stagedCount = isRepo ? (gitStatus?.staged?.length ?? 0) : 0;
  const totalChanges = unstagedCount + stagedCount;
  const branchName = gitStatus?.branch ?? "";
  const gitTooltip = isRepo
    ? `${branchName || "HEAD detached"} · ${totalChanges} change${
        totalChanges === 1 ? "" : "s"
      } · click to view`
    : "Open a git repository to see status";

  const openGitTab = () => {
    setRightPanelTab("git");
  };

  const tauriDesktop = mounted && isTauri();
  const isMac = mounted && isMacPlatform();
  const needsTrafficLightsPad = tauriDesktop && isMac;
  const sidebarLabel = sidebarCollapsed ? t("show_sidebar") : t("hide_sidebar");
  const noDragStyle = tauriDesktop ? ({ WebkitAppRegion: "no-drag" } as React.CSSProperties) : undefined;

  return (
    <header
      data-tauri-drag-region="deep"
      className="h-8 shrink-0 border-b bg-background/80 backdrop-blur-sm flex items-center gap-0.5 px-1.5 select-none"
      style={tauriDesktop ? { WebkitAppRegion: "drag" } as React.CSSProperties : undefined}
    >
      {/* Sidebar toggle — left edge */}
      <div className={needsTrafficLightsPad ? "ps-[80px] flex items-center gap-0.5" : "flex items-center gap-0.5"}>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="size-6 inline-flex"
              onClick={onToggleSidebar}
              aria-label={sidebarLabel}
              data-tauri-drag-region="false"
              style={noDragStyle}
            >
              {sidebarCollapsed ? <PanelLeftOpen className="size-3" /> : <PanelLeftClose className="size-3" />}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{sidebarLabel}</TooltipContent>
        </Tooltip>

        <div className="md:hidden">
          <HermOSLogo size={16} />
        </div>
      </div>

      {/* Center spacer stays draggable; only the interactive cluster opts out */}
      <div className="flex-1 flex items-center justify-center min-w-0">
        <div
          className="flex items-center gap-1 min-w-0"
          data-tauri-drag-region="false"
          style={noDragStyle}
        >
        {/* Git status indicator */}
        {isRepo && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="h-6 gap-1 px-1 text-xs"
                onClick={openGitTab}
                aria-label={gitTooltip}
              >
                <GitBranch className="size-3 text-brand" />
                <span className="max-w-[64px] truncate font-mono text-foreground/80">
                  {branchName || "HEAD"}
                </span>
                {totalChanges > 0 && (
                  <span className="flex items-center gap-0.5">
                    {unstagedCount > 0 && (
                      <Badge
                        variant="outline"
                        className="h-4 min-w-4 px-1 text-[10px] font-mono tabular-nums text-warning border-warning/40 bg-warning/5"
                      >
                        {unstagedCount}
                      </Badge>
                    )}
                    {stagedCount > 0 && (
                      <Badge
                        variant="outline"
                        className="h-4 min-w-4 px-1 text-[10px] font-mono tabular-nums text-brand border-brand/40 bg-brand/5"
                      >
                        {stagedCount}
                      </Badge>
                    )}
                  </span>
                )}
                {totalChanges === 0 && (
                  <Check className="size-2 text-brand" aria-hidden />
                )}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{gitTooltip}</TooltipContent>
          </Tooltip>
        )}

        {/* Export button — only shown when a persisted conversation is active */}
        {activeConversationId && !isPendingConversationId(activeConversationId) && (
          <ChatExportButton
            conversationId={activeConversationId}
            title={activeConversation?.title ?? ""}
            className="h-6 px-1"
          />
        )}

        {/* Background running session shortcut pill */}
        {bgRunningId && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="outline"
                size="sm"
                className="h-6 gap-1.5 px-2 text-xs border-brand/35 bg-brand/5 hover:bg-brand/10 hover:border-brand/55 text-brand transition-colors"
                onClick={() => void selectConversation(bgRunningId)}
                aria-label={`${t("go_to_session")}: ${bgRunningSession?.title ? displayConversationTitle(bgRunningSession.title, t) : t("conversation")}`}
              >
                <span className="relative flex size-2 shrink-0" aria-hidden>
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-brand/70 opacity-75" />
                  <span className="relative inline-flex size-2 rounded-full bg-brand" />
                </span>
                <Bot className="size-3 shrink-0" />
                <span className="max-w-[120px] truncate font-medium">
                  {bgRunningSession?.title ? displayConversationTitle(bgRunningSession.title, t) : t("conversation")}
                </span>
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              {t("agent_running_in_session", { title: bgRunningSession?.title ? displayConversationTitle(bgRunningSession.title, t) : t("conversation") })} · {t("go_to_session")}
            </TooltipContent>
          </Tooltip>
        )}

        {/* Unified command palette pill */}
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              className="h-6 gap-1.5 px-2 text-[11px] text-muted-foreground hover:text-foreground hover:border-border bg-muted/40 hover:bg-muted/70 border-border/60 rounded-md transition-colors"
              onClick={() => setCommandOpen(true)}
              aria-label={t("open_command_palette")}
            >
              <Search className="size-3 shrink-0" />
              <span className="hidden sm:inline truncate max-w-[110px]">{t("quick_switch")}</span>
              <kbd className="rounded border bg-background/80 px-1 text-[9px] font-mono text-muted-foreground">
                {isMac ? "⌘K" : "Ctrl K"}
              </kbd>
            </Button>
          </TooltipTrigger>
          <TooltipContent>{t("command_palette_shortcut")}</TooltipContent>
        </Tooltip>

        {/* Native Computer Use preview/control hub */}
        <ComputerUseButton />

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="size-6"
              onClick={cycle}
              aria-label={`${t("theme")}: ${themeLabel}`}
            >
              <ThemeIcon className="size-3" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{t("theme")}: {themeLabel}</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="size-6"
              onClick={() => setSettingsOpen(true)}
              aria-label={t("open_settings")}
            >
              <SettingsIcon className="size-3" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{t("settings")}</TooltipContent>
        </Tooltip>
        </div>
      </div>

      {/* Right panel toggle — right edge */}
      <div data-tauri-drag-region="false" style={noDragStyle}>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="size-6 inline-flex"
              onClick={onToggleRight}
              aria-label={rightCollapsed ? t("show_right_panel") : t("hide_right_panel")}
            >
              {rightCollapsed ? <PanelRightOpen className="size-3" /> : <PanelRightClose className="size-3" />}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{rightCollapsed ? t("show_right_panel") : t("hide_right_panel")}</TooltipContent>
        </Tooltip>
      </div>

      {/* Persistent update button — sits with the window controls like a
          browser download button. Never auto-dismisses; the user chooses
          whether and when to download. macOS renders it at the right edge
          (traffic lights live on the left via Overlay). */}
      <div
        className="shrink-0 ms-0.5 flex items-center"
        data-tauri-drag-region="false"
        style={noDragStyle}
      >
        <UpdateButton />
      </div>

      {/* Native window controls — desktop only (non-macOS); macOS uses native traffic lights via Overlay */}
      {tauriDesktop && !isMac && (
        <>
          <div className="h-4 w-px shrink-0 bg-border/60 ms-1" aria-hidden />
          <div
            data-tauri-drag-region="false"
            style={noDragStyle}
            className="shrink-0 -me-1.5"
          >
            <WindowControls />
          </div>
        </>
      )}
    </header>
  );
}
