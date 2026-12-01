"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import {
  Plug,
  Puzzle,
  Terminal as TerminalIcon,
  FolderTree,
  Globe,
  FileText,
  FileCode,
  Bot,
  ListTree,
  GitBranch,
  Sparkles,
  TriangleAlert,
  ChevronDown,
  ChevronUp,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  Minimize2,
  Plus,
  X,
} from "lucide-react";
import { ErrorBoundary } from "@/components/ide/error-boundary";
import { DockLauncher } from "@/components/panels/dock-launcher";
import {
  LAUNCHER_TAB_ID,
  createDockTabForPanel,
  tabToRightPanelTab,
  type DockTab,
} from "@/lib/dock-tabs";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/app-store";
import type { RightPanelTab } from "@/stores/app-store";
import { useTranslation } from "@/hooks/use-translation";
import { tOr } from "@/lib/i18n";

function PanelSkeleton() {
  return (
    <div className="flex h-full w-full items-center justify-center p-8">
      <Loader2 className="size-5 animate-spin text-muted-foreground" />
    </div>
  );
}

const WorkspacePanel = dynamic<{ dockFilePath?: string | null }>(
  () => import("@/components/panels/workspace-panel").then((m) => ({ default: m.WorkspacePanel })),
  { ssr: false, loading: () => <PanelSkeleton /> },
);
const ArtifactPanel = dynamic(
  () => import("@/components/panels/artifact-panel").then((m) => ({ default: m.ArtifactPanel })),
  { ssr: false, loading: () => <PanelSkeleton /> },
);
const OutlinePanel = dynamic(
  () => import("@/components/panels/outline-panel").then((m) => ({ default: m.OutlinePanel })),
  { ssr: false, loading: () => <PanelSkeleton /> },
);
const McpPanel = dynamic(
  () => import("@/components/panels/mcp-panel").then((m) => ({ default: m.McpPanel })),
  { ssr: false, loading: () => <PanelSkeleton /> },
);
const PluginsPanel = dynamic(
  () => import("@/components/panels/plugins-panel").then((m) => ({ default: m.PluginsPanel })),
  { ssr: false, loading: () => <PanelSkeleton /> },
);
const SkillsPanel = dynamic(
  () => import("@/components/panels/skills-panel").then((m) => ({ default: m.SkillsPanel })),
  { ssr: false, loading: () => <PanelSkeleton /> },
);
const TerminalPanel = dynamic(
  () => import("@/components/panels/terminal-panel").then((m) => ({ default: m.TerminalPanel })),
  { ssr: false, loading: () => <PanelSkeleton /> },
);
const BrowserPanel = dynamic(
  () => import("@/components/panels/browser-panel").then((m) => ({ default: m.BrowserPanel })),
  { ssr: false, loading: () => <PanelSkeleton /> },
);
const OfficePanel = dynamic(
  () => import("@/components/panels/office-panel").then((m) => ({ default: m.OfficePanel })),
  { ssr: false, loading: () => <PanelSkeleton /> },
);
const SubagentsPanel = dynamic(
  () => import("@/components/panels/subagents-panel").then((m) => ({ default: m.SubagentsPanel })),
  { ssr: false, loading: () => <PanelSkeleton /> },
);
const SubagentChatPanel = dynamic(
  () => import("@/components/panels/subagent-chat-panel").then((m) => ({ default: m.SubagentChatPanel })),
  { ssr: false, loading: () => <PanelSkeleton /> },
);
const GitPanel = dynamic(
  () => import("@/components/panels/git-panel").then((m) => ({ default: m.GitPanel })),
  { ssr: false, loading: () => <PanelSkeleton /> },
);
const ProblemsPanel = dynamic(
  () => import("@/components/panels/problems-panel").then((m) => ({ default: m.ProblemsPanel })),
  { ssr: false, loading: () => <PanelSkeleton /> },
);
const MediaPanel = dynamic(
  () => import("@/components/panels/media-panel").then((m) => ({ default: m.MediaPanel })),
  { ssr: false, loading: () => <PanelSkeleton /> },
);

/**
 * Single source of truth for the right-panel tabs. IdeShell derives the
 * ⌘1-9 shortcut order and the collapsed-rail icons from this list so the
 * keyboard, rail, and tab bar can never drift apart.
 */
export const RIGHT_PANEL_TABS: { value: RightPanelTab; label: string; icon: React.ElementType }[] = [
  { value: "files", label: "Files", icon: FolderTree },
  { value: "artifacts", label: "Artifacts", icon: Sparkles },
  { value: "outline", label: "Outline", icon: ListTree },
  { value: "mcp", label: "MCP", icon: Plug },
  { value: "plugins", label: "Plugins", icon: Puzzle },
  { value: "skills", label: "Skills", icon: Sparkles },
  { value: "terminal", label: "Terminal", icon: TerminalIcon },
  { value: "browser", label: "Browser", icon: Globe },
  { value: "office", label: "Office", icon: FileText },
  { value: "subagents", label: "Subagents", icon: Bot },
  { value: "git", label: "Git", icon: GitBranch },
  { value: "problems", label: "Problems", icon: TriangleAlert },
];

const PANEL_COMPONENTS: Record<RightPanelTab, React.ComponentType> = {
  files: WorkspacePanel,
  artifacts: ArtifactPanel,
  outline: OutlinePanel,
  mcp: McpPanel,
  plugins: PluginsPanel,
  skills: SkillsPanel,
  terminal: TerminalPanel,
  browser: BrowserPanel,
  office: OfficePanel,
  subagents: SubagentsPanel,
  git: GitPanel,
  problems: ProblemsPanel,
};

const TAB_ICON_MAP = new Map<RightPanelTab, React.ElementType>(
  RIGHT_PANEL_TABS.map((item) => [item.value, item.icon]),
);

function getDockTabIcon(dockTab: DockTab): React.ElementType {
  if (dockTab.kind === "browser") return Globe;
  if (dockTab.kind === "media") return ImageIcon;
  if (dockTab.kind === "subagent") return Bot;
  if (dockTab.kind === "file") return FileCode;
  return (dockTab.panel && TAB_ICON_MAP.get(dockTab.panel)) ?? FolderTree;
}

export const RightPanel = React.memo(function RightPanel() {
  const { t, language } = useTranslation();
  const langKey = language ?? "en";
  const tab = useAppStore((s) => s.rightPanelTab);
  const openDockTabs = useAppStore((s) => s.openDockTabs);
  const activeDockTabId = useAppStore((s) => s.activeDockTabId);
  const setActiveDockTab = useAppStore((s) => s.setActiveDockTab);
  const closeDockTab = useAppStore((s) => s.closeDockTab);
  const openDockTab = useAppStore((s) => s.openDockTab);
  const openLauncherTab = useAppStore((s) => s.openLauncherTab);
  const activeFileTab = useAppStore((s) => s.activeFileTab);
  const openFiles = useAppStore((s) => s.openFiles);
  const openFileTab = useAppStore((s) => s.openFileTab);
  const setActiveFileTab = useAppStore((s) => s.setActiveFileTab);
  const chatLayoutMode = useAppStore((s) => s.chatLayoutMode);
  const toggleChatCollapsed = useAppStore((s) => s.toggleChatCollapsed);
  const isPanelFocused = chatLayoutMode === "collapsed";

  const [tabBarCollapsed, setTabBarCollapsed] = React.useState(false);
  const tabListRef = React.useRef<HTMLDivElement>(null);
  const prevRightPanelTabRef = React.useRef<RightPanelTab | null>(null);

  // Compatibility sync: if callers/tests mutate `rightPanelTab` directly via
  // `useAppStore.setState({ rightPanelTab })`, reflect it into dynamic dock tabs
  // without overriding an explicitly opened Launcher tab.
  React.useEffect(() => {
    const prev = prevRightPanelTabRef.current;
    prevRightPanelTabRef.current = tab;
    const currentActive = openDockTabs.find((d) => d.id === activeDockTabId) ?? null;
    if (activeDockTabId === LAUNCHER_TAB_ID && prev === tab) {
      return;
    }
    if (!currentActive || tabToRightPanelTab(currentActive, tab) !== tab) {
      openDockTab(createDockTabForPanel(tab), { focus: true, openPanel: false });
    }
  }, [tab, activeDockTabId, openDockTabs, openDockTab]);

  const effectiveActiveTabId = activeDockTabId ?? (openDockTabs[0]?.id ?? LAUNCHER_TAB_ID);
  const activeDockTab = React.useMemo(
    () => openDockTabs.find((d) => d.id === effectiveActiveTabId) ?? null,
    [openDockTabs, effectiveActiveTabId],
  );

  // Sync file tab selection when switching to a file dock tab.
  React.useEffect(() => {
    if (activeDockTab?.kind !== "file" || !activeDockTab.filePath) return;
    const targetPath = activeDockTab.filePath;
    if (!openFiles.includes(targetPath)) {
      openFileTab(targetPath);
    } else if (activeFileTab !== targetPath) {
      setActiveFileTab(targetPath);
    }
  }, [activeDockTab, activeFileTab, openFiles, openFileTab, setActiveFileTab]);

  // Auto-scroll active tab into view smoothly.
  React.useEffect(() => {
    if (tabListRef.current) {
      const activeEl = tabListRef.current.querySelector<HTMLElement>('[data-state="active"]');
      if (activeEl) {
        activeEl.scrollIntoView?.({ behavior: "smooth", block: "nearest", inline: "nearest" });
      }
    }
  }, [effectiveActiveTabId]);

  // Mouse-wheel horizontal scroll for the tab strip (native non-passive listener).
  React.useEffect(() => {
    const el = tabListRef.current;
    if (!el || tabBarCollapsed) return;
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      const max = el.scrollWidth - el.clientWidth;
      if (max <= 1) return;
      const isRTL = getComputedStyle(el).direction === "rtl";
      const delta = isRTL ? -e.deltaY : e.deltaY;
      const pos = isRTL ? -el.scrollLeft : el.scrollLeft;
      if ((delta > 0 && pos >= max - 1) || (delta < 0 && pos <= 1)) return;
      e.preventDefault();
      el.scrollLeft += delta;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [tabBarCollapsed]);

  const getDisplayTitle = React.useCallback(
    (dockTab: DockTab) => {
      if (dockTab.kind === "panel" && dockTab.panel) {
        return t(dockTab.panel);
      }
      return dockTab.title;
    },
    [t],
  );

  const activeTabLabel =
    effectiveActiveTabId === LAUNCHER_TAB_ID
      ? tOr("new_tab", "New Tab", langKey)
      : activeDockTab
        ? getDisplayTitle(activeDockTab)
        : t(tab);

  const focusTabByIndex = React.useCallback(
    (idx: number) => {
      const target = openDockTabs[idx];
      if (!target) return;
      setActiveDockTab(target.id);
      requestAnimationFrame(() => {
        const el = tabListRef.current?.querySelector<HTMLElement>(
          `[data-testid="dock-tab-${CSS.escape(target.id)}"]`,
        );
        el?.focus();
      });
    },
    [openDockTabs, setActiveDockTab],
  );

  const hasFilesWorkspaceTab = React.useMemo(
    () => openDockTabs.some((d) => d.kind === "file" || (d.kind === "panel" && d.panel === "files")),
    [openDockTabs],
  );
  const isFilesWorkspaceActive = Boolean(
    activeDockTab &&
      (activeDockTab.kind === "file" || (activeDockTab.kind === "panel" && activeDockTab.panel === "files")),
  );
  const nonWorkspaceTabs = React.useMemo(
    () => openDockTabs.filter((d) => d.kind !== "file" && !(d.kind === "panel" && d.panel === "files")),
    [openDockTabs],
  );

  const renderTabContent = (dockTab: DockTab) => {
    if (dockTab.kind === "media") {
      return (
        <MediaPanel
          key={dockTab.id}
          src={dockTab.mediaSrc ?? ""}
          title={dockTab.title}
          filePath={dockTab.filePath}
          mimeType={dockTab.mimeType}
          sizeBytes={dockTab.sizeBytes}
        />
      );
    }
    if (dockTab.kind === "browser") {
      return (
        <BrowserPanel
          key={dockTab.id}
          sessionKey={dockTab.sessionKey}
          initialUrl={dockTab.initialUrl}
        />
      );
    }
    if (dockTab.kind === "subagent") {
      return (
        <SubagentChatPanel
          key={dockTab.id}
          subagentId={dockTab.subagentId!}
          onBack={() => closeDockTab(dockTab.id)}
        />
      );
    }
    const PanelComponent = PANEL_COMPONENTS[dockTab.panel ?? "files"];
    return <PanelComponent />;
  };

  const focusToggleButton = (
    <button
      type="button"
      data-testid="dock-maximize-btn"
      onClick={() => toggleChatCollapsed()}
      className={cn(
        "shrink-0 p-1.5 rounded hover:bg-accent transition-colors text-muted-foreground hover:text-foreground",
        isPanelFocused && "text-brand",
      )}
      title={isPanelFocused ? "Restore split view" : "Focus right panel"}
      aria-label={isPanelFocused ? "Restore split view" : "Focus right panel"}
    >
      {isPanelFocused ? (
        <Minimize2 className="size-3.5" />
      ) : (
        <Maximize2 className="size-3.5" />
      )}
    </button>
  );

  return (
    <div className="flex h-full min-h-0 min-w-0 w-full flex-col bg-card overflow-hidden">
      <div className="shrink-0 flex items-center border-b px-1 py-0.5 bg-muted/20 gap-1 min-w-0">
        {!tabBarCollapsed ? (
          <>
            <div
              ref={tabListRef}
              className="min-w-0 overflow-x-auto overflow-y-hidden overscroll-x-contain flex items-center py-0.5 scroll-smooth"
              style={{ scrollbarWidth: "none", msOverflowStyle: "none" }}
            >
              <div
                role="tablist"
                aria-label={tOr("dock_tabs_aria", "Dock tabs", langKey)}
                className="h-8 inline-flex flex-row items-center gap-0.5 whitespace-nowrap p-0 w-max shrink-0"
              >
                {openDockTabs.map((dockTab, idx) => {
                  const Icon = getDockTabIcon(dockTab);
                  const isActive = effectiveActiveTabId === dockTab.id;
                  const title = getDisplayTitle(dockTab);
                  return (
                    <div
                      key={dockTab.id}
                      role="tab"
                      aria-selected={isActive}
                      aria-label={title}
                      tabIndex={isActive ? 0 : -1}
                      data-testid={`dock-tab-${dockTab.id}`}
                      data-state={isActive ? "active" : "inactive"}
                      onClick={() => setActiveDockTab(dockTab.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setActiveDockTab(dockTab.id);
                        } else if (e.key === "ArrowRight") {
                          e.preventDefault();
                          focusTabByIndex((idx + 1) % openDockTabs.length);
                        } else if (e.key === "ArrowLeft") {
                          e.preventDefault();
                          focusTabByIndex((idx - 1 + openDockTabs.length) % openDockTabs.length);
                        } else if (e.key === "Home") {
                          e.preventDefault();
                          focusTabByIndex(0);
                        } else if (e.key === "End") {
                          e.preventDefault();
                          focusTabByIndex(openDockTabs.length - 1);
                        }
                      }}
                      title={title}
                      className={cn(
                        "group inline-flex items-center gap-1 rounded-md h-7 px-2 shrink-0 text-xs transition-all cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-ring",
                        isActive
                          ? "bg-background text-foreground shadow-xs font-medium"
                          : "text-muted-foreground hover:text-foreground hover:bg-accent/50",
                      )}
                    >
                      <Icon className="size-3.5 shrink-0" />
                      <span className="truncate max-w-[110px]">{title}</span>
                      {dockTab.busy && (
                        <span
                          className="size-1.5 rounded-full bg-emerald-500 animate-pulse shrink-0"
                          aria-hidden="true"
                        />
                      )}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          closeDockTab(dockTab.id);
                        }}
                        aria-label={`Close ${title}`}
                        title={`Close ${title}`}
                        className={cn(
                          "rounded p-0.5 text-muted-foreground hover:text-foreground hover:bg-muted/80 transition-opacity shrink-0",
                          isActive ? "opacity-80 hover:opacity-100" : "opacity-0 group-hover:opacity-100 focus:opacity-100",
                        )}
                      >
                        <X className="size-3" />
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
            <button
              type="button"
              data-testid="dock-add-tab-btn"
              onClick={openLauncherTab}
              aria-label={tOr("open_new_tab", "Open new tab", langKey)}
              title={tOr("open_new_tab", "Open new tab", langKey)}
              className={cn(
                "shrink-0 p-1.5 rounded-md transition-colors text-muted-foreground hover:text-foreground hover:bg-accent/60",
                effectiveActiveTabId === LAUNCHER_TAB_ID && "bg-background text-foreground shadow-xs",
              )}
            >
              <Plus className="size-3.5" />
            </button>
            <div className="flex-1 min-w-0" />
            {focusToggleButton}
            <button
              type="button"
              onClick={() => setTabBarCollapsed(true)}
              className="shrink-0 p-1.5 rounded hover:bg-accent transition-colors border-s ps-1.5 ms-0.5 text-muted-foreground hover:text-foreground"
              title={t("hide_tabs")}
              aria-label={t("hide_tabs")}
            >
              <ChevronUp className="size-3.5" />
            </button>
          </>
        ) : (
          <div className="flex items-center justify-between w-full px-1">
            <button
              type="button"
              onClick={() => setTabBarCollapsed(false)}
              className="flex items-center gap-1.5 px-2 py-1 rounded hover:bg-accent transition-colors text-xs text-muted-foreground hover:text-foreground font-medium"
              title={t("show_tabs")}
              aria-label={t("show_tabs")}
            >
              <ChevronDown className="size-3.5" />
              <span>{activeTabLabel}</span>
            </button>
            <div className="flex items-center gap-0.5">
              {focusToggleButton}
              <button
                type="button"
                data-testid="dock-add-tab-btn"
                onClick={() => {
                  setTabBarCollapsed(false);
                  openLauncherTab();
                }}
                aria-label={tOr("open_new_tab", "Open new tab", langKey)}
                title={tOr("open_new_tab", "Open new tab", langKey)}
                className="p-1 rounded hover:bg-accent transition-colors text-muted-foreground hover:text-foreground"
              >
                <Plus className="size-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="flex-1 min-h-0 min-w-0 w-full overflow-hidden relative">
        {hasFilesWorkspaceTab && (
          <div
            data-testid="dock-tabpanel-workspace"
            className={cn("h-full w-full min-w-0 flex-col", isFilesWorkspaceActive ? "flex" : "hidden")}
          >
            <React.Activity mode={isFilesWorkspaceActive ? "visible" : "hidden"}>
              <ErrorBoundary fallbackTitle="files_panel_error">
                <WorkspacePanel
                  dockFilePath={
                    activeDockTab?.kind === "panel" && activeDockTab.panel === "files"
                      ? null
                      : activeDockTab?.kind === "file"
                        ? (activeDockTab.filePath ?? null)
                        : (activeFileTab ?? null)
                  }
                />
              </ErrorBoundary>
            </React.Activity>
          </div>
        )}

        {nonWorkspaceTabs.map((dockTab) => {
          const isActive = effectiveActiveTabId === dockTab.id;
          return (
            <div
              key={dockTab.id}
              data-testid={`dock-tabpanel-${dockTab.id}`}
              className={cn("h-full w-full min-w-0 flex-col", isActive ? "flex" : "hidden")}
            >
              <React.Activity mode={isActive ? "visible" : "hidden"}>
                <ErrorBoundary fallbackTitle={`${dockTab.panel ?? dockTab.kind}_panel_error`}>
                  {renderTabContent(dockTab)}
                </ErrorBoundary>
              </React.Activity>
            </div>
          );
        })}

        {effectiveActiveTabId === LAUNCHER_TAB_ID && (
          <div className="h-full w-full min-w-0 flex flex-col">
            <ErrorBoundary fallbackTitle="launcher_panel_error">
              <DockLauncher />
            </ErrorBoundary>
          </div>
        )}
      </div>
    </div>
  );
});
