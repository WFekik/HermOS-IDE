"use client";

import * as React from "react";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import type { ImperativePanelGroupHandle, ImperativePanelHandle } from "react-resizable-panels";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Plus,
  Settings as SettingsIcon,
  MessageSquare,
  Maximize2,
  Eye,
  X,
  Send,
  SendHorizonal,
  Square,
  Globe,
} from "lucide-react";
import { Sidebar } from "@/components/ide/sidebar";
import { TopBar } from "@/components/ide/top-bar";
import { ChatView } from "@/components/ide/chat-view";
import { StatusBar } from "@/components/ide/status-bar";
import { TaskProgress } from "@/components/ide/task-progress";
import { MessageRenderer } from "@/components/ide/message-renderer";
import { PermissionPromptCard } from "@/components/ide/composer";
import { QuestionPromptCard } from "@/components/ide/question-prompt";
import { RightPanel, RIGHT_PANEL_TABS } from "@/components/panels/right-panel";
import {
  LAUNCHER_TAB_ID,
  browserDockTabId,
  isComposerInputFocused,
  shouldAutoFocusBrowserTab,
  tabToRightPanelTab,
  type DockTab,
} from "@/lib/dock-tabs";
import dynamic from "next/dynamic";
// Code-split heavy modal overlays out of the initial `/` bundle; settings
// chunks warm during idle while palette/shortcuts/grep load on first open.
const SettingsDialog = dynamic(
  () => import("@/components/settings/settings-dialog").then((m) => ({ default: m.SettingsDialog })),
  { ssr: false, loading: () => null },
);
const CommandPalette = dynamic(
  () => import("@/components/ide/command-palette").then((m) => ({ default: m.CommandPalette })),
  { ssr: false, loading: () => null },
);
const KeyboardShortcuts = dynamic(
  () => import("@/components/ide/keyboard-shortcuts").then((m) => ({ default: m.KeyboardShortcuts })),
  { ssr: false, loading: () => null },
);
const FindInFilesPanel = dynamic(
  () => import("@/components/panels/find-in-files-panel").then((m) => ({ default: m.FindInFilesPanel })),
  { ssr: false, loading: () => null },
);
const ComputerMiniBar = dynamic(
  () => import("@/components/ide/computer-mini-bar").then((m) => ({ default: m.ComputerMiniBar })),
  { ssr: false, loading: () => null },
);
import { HermOSLogo } from "@/components/brand/hermos-logo";
import { ErrorBoundary } from "@/components/ide/error-boundary";
import { dispatchExportConversation } from "@/components/ide/chat-export-button";
import { useAppStore, isPendingConversationId } from "@/stores/app-store";
import { apiPost } from "@/lib/api-client";
import { useChatStreamActions } from "@/hooks/use-chat-stream";
import { subscribeBrowserEvents } from "@/lib/browser-client";
import { useIsTablet, useIsMobile } from "@/hooks/use-mobile";
import { useSubagentPermissionStream } from "@/hooks/use-subagent-permissions";
import { installAudioUnlock } from "@/lib/sounds";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { isMacPlatform } from "@/lib/platform";
import { isTauri } from "@/lib/tauri";
import type { RightPanelTab } from "@/stores/app-store";
import { useTranslation } from "@/hooks/use-translation";

/* The thin 48px rails shown when the sidebar / right panel are
   collapsed. Matches VS Code's "icon-only" collapse behavior — the
   user still sees the active affordances (logo + new chat + settings
   on the left; tab icons on the right) and can click to re-expand. */
const RAIL_WIDTH_PX = 48;
const CHAT_RAIL_WIDTH_PX = 44;

/* ⌘1-9 switch right-panel tabs; the order (and the collapsed rail's
   icons below) derive from RIGHT_PANEL_TABS so the keyboard shortcuts,
   rail, and tab bar always agree. */
const RIGHT_PANEL_TAB_ORDER: RightPanelTab[] = RIGHT_PANEL_TABS.map((t) => t.value);

function resolveEffectiveActiveDockTab(
  openDockTabs: DockTab[],
  activeDockTabId: string | null,
  rightPanelTab: RightPanelTab,
): DockTab | null {
  if (!activeDockTabId) return null;
  if (activeDockTabId === LAUNCHER_TAB_ID) {
    return {
      id: LAUNCHER_TAB_ID,
      kind: "launcher",
      scope: "conversation",
      title: "New Tab",
    };
  }
  const found = openDockTabs.find((t) => t.id === activeDockTabId) ?? null;
  if (!found) return null;
  return tabToRightPanelTab(found, rightPanelTab) === rightPanelTab ? found : null;
}

export function IdeShell() {
  const { t } = useTranslation();
  const [miniBarOpen, setMiniBarOpen] = React.useState(false);

  React.useEffect(() => {
    const onToggle = (evt: Event) => {
      const open = Boolean((evt as CustomEvent<{ open?: boolean }>).detail?.open);
      setMiniBarOpen(open);
    };
    window.addEventListener("hermos:computer-floating-bar", onToggle);
    return () => window.removeEventListener("hermos:computer-floating-bar", onToggle);
  }, []);
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const chatLayoutMode = useAppStore((s) => s.chatLayoutMode);
  const chatPeekOpen = useAppStore((s) => s.chatPeekOpen);
  const setChatPeekOpen = useAppStore((s) => s.setChatPeekOpen);
  const restoreChatLayout = useAppStore((s) => s.restoreChatLayout);
  const browserActivity = useAppStore((s) => s.browserActivity);

  // Subagent tool approvals are user-scoped: a worker blocked on a decision
  // in a background conversation must still reach the user.
  useSubagentPermissionStream();
  React.useEffect(() => installAudioUnlock(), []);

  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const settingsTab = useAppStore((s) => s.settingsTab);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
  const setRightPanelTab = useAppStore((s) => s.setRightPanelTab);
  const rightPanelTab = useAppStore((s) => s.rightPanelTab);
  const rightPanelOpen = useAppStore((s) => s.rightPanelOpen);
  const setRightPanelOpen = useAppStore((s) => s.setRightPanelOpen);
  const setCommandOpen = useAppStore((s) => s.setCommandOpen);
  const commandOpen = useAppStore((s) => s.commandOpen);
  const toggleShortcutsOpen = useAppStore((s) => s.toggleShortcutsOpen);
  const shortcutsOpen = useAppStore((s) => s.shortcutsOpen);
  const setFindInFilesOpen = useAppStore((s) => s.setFindInFilesOpen);
  const findInFilesOpen = useAppStore((s) => s.findInFilesOpen);
  const [commandLoaded, setCommandLoaded] = React.useState(commandOpen);
  const [shortcutsLoaded, setShortcutsLoaded] = React.useState(shortcutsOpen);
  const [findInFilesLoaded, setFindInFilesLoaded] = React.useState(findInFilesOpen);
  React.useEffect(() => {
    if (commandOpen) setCommandLoaded(true);
  }, [commandOpen]);
  React.useEffect(() => {
    if (shortcutsOpen) setShortcutsLoaded(true);
  }, [shortcutsOpen]);
  React.useEffect(() => {
    if (findInFilesOpen) setFindInFilesLoaded(true);
  }, [findInFilesOpen]);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const isStreaming = useAppStore((s) =>
    s.activeConversationId
      ? s.streamingStateByConversation[s.activeConversationId]?.isStreaming ?? false
      : s.isStreaming,
  );
  const pendingPermissionPrompt = useAppStore((s) =>
    s.activeConversationId
      ? s.permissionPromptsByConversation[s.activeConversationId] ?? s.permissionPrompt
      : s.permissionPrompt,
  );
  const pendingQuestionPrompt = useAppStore((s) =>
    s.activeConversationId
      ? s.questionPromptsByConversation[s.activeConversationId] ?? null
      : s.questionPrompt,
  );

  const rightCollapsed = !rightPanelOpen;
  const isTablet = useIsTablet();
  const isMobile = useIsMobile();
  const openSettings = React.useCallback(() => setSettingsOpen(true), [setSettingsOpen]);
  const openCommand = React.useCallback(() => setCommandOpen(true), [setCommandOpen]);
  const closeSidebar = React.useCallback(() => {
    useAppStore.setState({ sidebarCollapsed: true });
  }, []);
  const closeRightPanel = React.useCallback(() => {
    setRightPanelOpen(false);
  }, [setRightPanelOpen]);

  // Warm the code-split settings chunks while the shell idles so the first
  // settings click opens instantly (dialog + providers tab module cache).
  React.useEffect(() => {
    const id = window.setTimeout(() => {
      import("@/components/settings/settings-dialog")
        .then(() => import("@/components/settings/tabs/providers-tab"))
        .catch(() => {});
    }, 2000);
    return () => window.clearTimeout(id);
  }, []);

  // Auto-collapse sidebar & right panel on tablet/mobile screens
  // to preserve main chat/editor width.
  React.useEffect(() => {
    if (isMobile || isTablet) {
      useAppStore.setState({ sidebarCollapsed: true });
      setRightPanelOpen(false);
    }
  }, [isTablet, isMobile, setRightPanelOpen]);

  const toggleRight = React.useCallback(() => {
    const current = useAppStore.getState().rightPanelOpen;
    setRightPanelOpen(!current);
  }, [setRightPanelOpen]);

  // Panel-resize fluidity: while a divider drags, iframes (browser preview,
  // artifacts) would swallow the pointer and stall the drag — the group opts
  // out via data-resizing (see globals.css). Double-clicking a divider
  // restores the default 25/52/23 layout (persisted by autoSaveId).
  const panelGroupRef = React.useRef<ImperativePanelGroupHandle | null>(null);
  const mainPanelRef = React.useRef<ImperativePanelHandle | null>(null);
  const rightPanelRef = React.useRef<ImperativePanelHandle | null>(null);
  const resetPanelLayout = React.useCallback(() => {
    try {
      const group = panelGroupRef.current;
      // Only reset when all three panels are mounted (nothing collapsed to a rail).
      if (group && group.getLayout().length === 3) group.setLayout([25, 52, 23]);
    } catch {
      /* non-fatal UI nicety */
    }
  }, []);

  // Subscribe to live browser activity SSE and react once per turn without hiding
  // the user's chat input or overriding pinned/dismissed layout preferences.
  React.useEffect(() => {
    return subscribeBrowserEvents((ev) => {
      try {
        const data = JSON.parse(ev.data) as {
          type?: string;
          active?: boolean;
          source?: "agent" | "subagent" | null;
          tool?: string | null;
          url?: string | null;
          title?: string | null;
          sessionKey?: string | null;
          scopeKey?: string | null;
          runId?: string | null;
          parentConversationId?: string | null;
          conversationId?: string | null;
          closed?: boolean;
        };
        if (data?.type !== "activity") return;
        const st = useAppStore.getState();
        const scopeKey = data.scopeKey ?? data.sessionKey ?? null;
        const eventConvId = data.parentConversationId ?? data.conversationId ?? null;
        st.recordBrowserActivityStep({
          scopeKey,
          runId: data.runId ?? null,
          tool: data.tool ?? null,
          url: data.url ?? null,
          active: Boolean(data.active),
        });
        if (scopeKey) st.setBrowserScopeActive(scopeKey, Boolean(data.active));
        const matchesActiveConv =
          !st.activeConversationId || !eventConvId || eventConvId === st.activeConversationId;
        if (matchesActiveConv) {
          st.setBrowserActivity({
            active: Boolean(data.active),
            source: data.source ?? null,
            tool: data.tool ?? null,
            url: data.url ?? null,
            conversationId: data.conversationId ?? null,
            sessionKey: scopeKey,
            parentConversationId: data.parentConversationId ?? null,
          });
        }
        const targetTabId = browserDockTabId(scopeKey);
        const activeTab = resolveEffectiveActiveDockTab(
          st.openDockTabs,
          st.activeDockTabId,
          st.rightPanelTab,
        );
        const autoFocus = data.closed || !matchesActiveConv
          ? false
          : shouldAutoFocusBrowserTab({
              rightPanelOpen: st.rightPanelOpen,
              activeTab,
              activePanelTab: st.rightPanelTab,
              source: data.source ?? null,
              targetTabId,
              rightPanelDismissed: st.browserAutoFocusDismissed,
              userPinnedLayout: st.userPinnedChatLayout,
              composerFocused: isComposerInputFocused(),
            });
        st.upsertBrowserDockTab({
          sessionKey: scopeKey,
          url: data.url ?? null,
          title: data.title ?? null,
          busy: Boolean(data.active),
          actorSource: data.source ?? null,
          conversationId:
            data.parentConversationId ?? data.conversationId ?? st.activeConversationId,
          closed: Boolean(data.closed),
          autoFocus,
        });
      } catch {
        /* ignore malformed browser SSE event */
      }
    });
  }, []);

  const browserActivityActive = browserActivity.active;
  const prevBrowserActivityRef = React.useRef(browserActivityActive);
  const autoFocusedTurnRef = React.useRef(false);
  React.useEffect(() => {
    autoFocusedTurnRef.current = false;
  }, [activeConversationId]);
  React.useEffect(() => {
    if (!isStreaming && !browserActivityActive) {
      autoFocusedTurnRef.current = false;
    }
  }, [isStreaming, browserActivityActive]);

  React.useEffect(() => {
    const wasActive = prevBrowserActivityRef.current;
    prevBrowserActivityRef.current = browserActivityActive;
    if (!wasActive && browserActivityActive) {
      const st = useAppStore.getState();
      const eventConvId =
        st.browserActivity.parentConversationId ?? st.browserActivity.conversationId ?? null;
      if (st.activeConversationId && eventConvId && eventConvId !== st.activeConversationId) {
        return;
      }
      const activeTab = resolveEffectiveActiveDockTab(
        st.openDockTabs,
        st.activeDockTabId,
        st.rightPanelTab,
      );
      const targetTabId = browserDockTabId(st.browserActivity.sessionKey);
      const allowFocus = shouldAutoFocusBrowserTab({
        rightPanelOpen: st.rightPanelOpen,
        activeTab,
        activePanelTab: st.rightPanelTab,
        source: st.browserActivity.source ?? null,
        targetTabId,
        rightPanelDismissed: st.browserAutoFocusDismissed,
        userPinnedLayout: st.userPinnedChatLayout,
        composerFocused: isComposerInputFocused(),
      });
      if (!allowFocus) return;
      // Only auto-open the browser side-by-side once per active turn; never
      // fight the user by re-expanding/collapsing on subsequent tool calls.
      if (!autoFocusedTurnRef.current && !st.userPinnedChatLayout && !st.browserAutoFocusDismissed) {
        autoFocusedTurnRef.current = true;
        st.focusBrowserPanel({
          mode: "compact",
          tab: "browser",
          sessionKey: st.browserActivity.sessionKey ?? null,
          collapseSidebar: true,
          currentLayout: panelGroupRef.current?.getLayout(),
        });
      } else if (st.browserActivity.sessionKey) {
        st.upsertBrowserDockTab({
          sessionKey: st.browserActivity.sessionKey,
          url: st.browserActivity.url ?? null,
          busy: true,
          actorSource: st.browserActivity.source ?? null,
          conversationId:
            st.browserActivity.parentConversationId ??
            st.browserActivity.conversationId ??
            st.activeConversationId,
          autoFocus: true,
        });
      } else {
        st.setRightPanelTab("browser");
      }
    }
  }, [browserActivityActive]);

  // Sync ImperativePanelHandle collapse/compact/expand with chatLayoutMode without unmounting ChatView.
  const isChatCollapsedDesktop = !isMobile && chatLayoutMode === "collapsed";
  const isChatCompactDesktop = !isMobile && chatLayoutMode === "compact";
  const preBrowserLayout = useAppStore((s) => s.preBrowserLayout);
  const savedPreCollapseLayoutRef = React.useRef<number[] | null>(null);
  const wasNonNormalLayoutRef = React.useRef(isChatCollapsedDesktop || isChatCompactDesktop);
  React.useEffect(() => {
    if (preBrowserLayout?.layout && preBrowserLayout.layout.length > 0) {
      savedPreCollapseLayoutRef.current = preBrowserLayout.layout;
    }
  }, [preBrowserLayout]);

  React.useEffect(() => {
    const group = panelGroupRef.current;
    const panel = mainPanelRef.current;
    if (!group) return;
    try {
      if (isChatCollapsedDesktop) {
        wasNonNormalLayoutRef.current = true;
        if (!rightCollapsed) {
          if (sidebarCollapsed) {
            group.setLayout([0, 100]);
            return;
          }
          const mounted = group.getLayout();
          const sidebarSize = mounted.length === 3 && mounted[0] >= 12 && mounted[0] <= 70 ? mounted[0] : 25;
          group.setLayout([sidebarSize, 0, 100 - sidebarSize]);
          return;
        }
        if (group.getLayout().length > 0 && panel) {
          panel.collapse();
        }
      } else if (isChatCompactDesktop) {
        wasNonNormalLayoutRef.current = true;
        if (!rightCollapsed) {
          if (sidebarCollapsed) {
            group.setLayout([36, 64]);
            return;
          }
          const mounted = group.getLayout();
          const sidebarSize = mounted.length === 3 && mounted[0] >= 12 && mounted[0] <= 70 ? mounted[0] : 25;
          const chatSize = 32;
          group.setLayout([sidebarSize, chatSize, Math.max(20, 100 - sidebarSize - chatSize)]);
        }
      } else if (wasNonNormalLayoutRef.current || (group.getLayout().length > 0 && panel?.isCollapsed())) {
        wasNonNormalLayoutRef.current = false;
        const expectedCount =
          1 + (!isMobile && !sidebarCollapsed ? 1 : 0) + (!isMobile && !rightCollapsed ? 1 : 0);
        const layoutToRestore = preBrowserLayout?.layout ?? savedPreCollapseLayoutRef.current;
        if (layoutToRestore && layoutToRestore.length === expectedCount) {
          group.setLayout(layoutToRestore);
        } else if (!isMobile && !rightCollapsed) {
          group.setLayout(sidebarCollapsed ? [65, 35] : [25, 52, 23]);
        } else if (group.getLayout().length > 0 && panel?.isCollapsed()) {
          panel.expand();
        }
        savedPreCollapseLayoutRef.current = null;
      }
    } catch {
      /* non-fatal if panel is unmounted during responsive switch */
    }
  }, [isChatCollapsedDesktop, isChatCompactDesktop, isMobile, rightCollapsed, sidebarCollapsed, preBrowserLayout]);

  // Auto-open Peek Drawer when human intervention (permission/question) arrives while collapsed.
  React.useEffect(() => {
    if (isChatCollapsedDesktop && (pendingPermissionPrompt || pendingQuestionPrompt)) {
      setChatPeekOpen(true);
    }
  }, [isChatCollapsedDesktop, pendingPermissionPrompt, pendingQuestionPrompt, setChatPeekOpen]);

  // Close mobile drawers or Peek Drawer on Escape.
  React.useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (isMobile && !sidebarCollapsed) {
        closeSidebar();
      } else if (isMobile && rightPanelOpen) {
        closeRightPanel();
      } else if (chatPeekOpen) {
        setChatPeekOpen(false);
      }
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [isMobile, sidebarCollapsed, rightPanelOpen, chatPeekOpen, closeSidebar, closeRightPanel, setChatPeekOpen]);

  // Tauri owns the native window, so F11 must toggle fullscreen explicitly.
  React.useEffect(() => {
    if (!isTauri()) return;
    const onFullscreenKey = (e: KeyboardEvent) => {
      if (e.key !== "F11" || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.repeat) return;
      e.preventDefault();
      e.stopPropagation();
      void (async () => {
        try {
          const { getCurrentWindow } = await import("@tauri-apps/api/window");
          const win = getCurrentWindow();
          await win.setFullscreen(!(await win.isFullscreen()));
        } catch {
          /* ignore - window API not ready */
        }
      })();
    };
    window.addEventListener("keydown", onFullscreenKey, true);
    return () => window.removeEventListener("keydown", onFullscreenKey, true);
  }, []);

  // Global keyboard shortcut handler.
  React.useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const meta = e.metaKey || e.ctrlKey;
      if (!meta) return;

      const tag = (e.target as HTMLElement | null)?.tagName?.toUpperCase();
      const inText =
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        (e.target as HTMLElement | null)?.isContentEditable;
      // Inside a modal dialog (palette, settings, confirm) global chrome
      // shortcuts stay dead — the dialog owns the keyboard. Everywhere else
      // (composer, editor, plain view) they work while typing.
      const inDialog =
        (e.target as HTMLElement | null)?.closest?.('[role="dialog"]') != null;
      const chromeOk = !inDialog;

      // ⌘? (shift+/) or ⌘/ — toggle shortcuts overlay.
      if ((e.key === "?" || e.key === "/") && !e.altKey) {
        // Allow ⌘/ inside text inputs too (it's not a typing conflict).
        e.preventDefault();
        toggleShortcutsOpen();
        return;
      }

      // ⌘K — command palette (allowed in text inputs).
      if (e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCommandOpen(true);
        return;
      }

      // ⌘, — settings (allowed in text inputs).
      if (e.key === ",") {
        e.preventDefault();
        setSettingsOpen(true);
        return;
      }

      // ⌘N — new conversation (skip if typing in an input — could be
      // creating a new file in the workspace panel).
      if (e.key.toLowerCase() === "n" && !inText) {
        e.preventDefault();
        void useAppStore
          .getState()
          .createConversation()
          .then(() => toast.success(t("cmd_new_conversation")));
        return;
      }

      // ⌘E — export the active conversation as Markdown. Allowed inside
      // text inputs (e.g. while typing in the composer) since it doesn't
      // conflict with typing. preventDefault stops some browsers from
      // using ⌘E for "Find".
      if (e.key.toLowerCase() === "e" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        const { activeConversationId } = useAppStore.getState();
        if (!activeConversationId || isPendingConversationId(activeConversationId)) {
          toast.error(t("export_no_conversation"));
          return;
        }
        dispatchExportConversation();
        return;
      }

      // ⌘⇧A — select all conversations (enters bulk-select mode in the
      // sidebar and selects every conversation row).
      if (e.shiftKey && e.key.toLowerCase() === "a" && !inText) {
        e.preventDefault();
        const s = useAppStore.getState();
        if (s.conversations.length === 0) {
          toast.error(t("no_conversations_select"));
          return;
        }
        s.setBulkSelectMode(true);
        s.selectAllConversations();
        return;
      }

      // ⌘⇧F — find in files (global workspace grep overlay). Allowed
      // inside text inputs so the user can hit it while typing in the
      // composer; the overlay's own search input is auto-focused.
      if (e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setFindInFilesOpen(true);
        return;
      }

      // ⌘L — go to line in the active file editor. preventDefault is
      // important: some browsers use ⌘L to focus the address bar; in
      // the app context we override. Allowed inside text inputs so the
      // user can hit it while typing in the composer or the editor
      // itself. The FileEditor listens for the `hermos:go-to-line`
      // window event and opens its dialog (no-op if no file is open).
      if (!e.shiftKey && !e.altKey && e.key.toLowerCase() === "l") {
        e.preventDefault();
        // In split mode, target the active side (left or right) so the
        // dialog opens on the focused editor.
        const st = useAppStore.getState();
        const side = st.splitEditorOpen ? st.splitEditorActive : "left";
        window.dispatchEvent(
          new CustomEvent("hermos:go-to-line", { detail: { side } }),
        );
        return;
      }

      // ⌘\ — toggle the split editor (open/close). Allowed inside text
      // inputs since it doesn't conflict with typing. preventDefault
      // stops some browsers from using ⌘\ for "show bookmarks bar".
      if (!e.shiftKey && !e.altKey && e.key === "\\") {
        e.preventDefault();
        useAppStore.getState().toggleSplitEditor();
        return;
      }

      // ⌘B — toggle sidebar (works while typing outside dialogs).
      if (e.key.toLowerCase() === "b" && chromeOk) {
        e.preventDefault();
        toggleSidebar();
        return;
      }

      // ⌘J — toggle right panel (works while typing outside dialogs).
      if (e.key.toLowerCase() === "j" && chromeOk) {
        e.preventDefault();
        toggleRight();
        return;
      }

      // ⌘1–9 — switch right-panel tab (works while typing outside dialogs).
      const numMatch = /^[1-9]$/.test(e.key);
      if (numMatch && chromeOk) {
        e.preventDefault();
        const idx = parseInt(e.key, 10) - 1;
        const tab = RIGHT_PANEL_TAB_ORDER[idx];
        if (tab) setRightPanelTab(tab);
        return;
      }

      // ⌘⇧P — alias for command palette (works while typing outside dialogs).
      if (e.shiftKey && e.key.toLowerCase() === "p" && chromeOk) {
        e.preventDefault();
        setCommandOpen(true);
        return;
      }
    };

    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [
    toggleSidebar,
    toggleRight,
    setRightPanelTab,
    setCommandOpen,
    setSettingsOpen,
    toggleShortcutsOpen,
    setFindInFilesOpen,
    t,
  ]);

  // Prevent accidental WebView history back/forward navigation (Mouse4/Mouse5,
  // BrowserBack/BrowserForward keys, Alt+Left/Right on Windows/Linux) from
  // leaving the IDE or returning to splash.html in the desktop shell.
  React.useEffect(() => {
    if (!isTauri()) return;
    const isMac = isMacPlatform();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "BrowserBack" || e.key === "BrowserForward") {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (
        !isMac &&
        e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        (e.key === "ArrowLeft" || e.key === "ArrowRight")
      ) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    const onMouseBackForward = (e: MouseEvent) => {
      if (e.button === 3 || e.button === 4) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("mousedown", onMouseBackForward, true);
    window.addEventListener("mouseup", onMouseBackForward, true);
    window.addEventListener("auxclick", onMouseBackForward, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("mousedown", onMouseBackForward, true);
      window.removeEventListener("mouseup", onMouseBackForward, true);
      window.removeEventListener("auxclick", onMouseBackForward, true);
    };
  }, []);

  // Subagent polling is handled by SubagentsPanel (single source of truth).
  // Do NOT add a second interval here — it would cause duplicate requests.

  return (
    <TooltipProvider delayDuration={200}>
      <div className="h-screen w-screen flex flex-col bg-background overflow-hidden">
        <ErrorBoundary fallbackTitle="Top bar encountered an error">
          <TopBar
            onToggleSidebar={toggleSidebar}
            sidebarCollapsed={sidebarCollapsed}
            onToggleRight={toggleRight}
            rightCollapsed={rightCollapsed}
          />
        </ErrorBoundary>
        <div className="flex-1 min-h-0 relative flex">
          {!isMobile && sidebarCollapsed && (
            <SidebarRail
              onExpand={toggleSidebar}
              onNewChat={() =>
                void useAppStore
                  .getState()
                  .createConversation()
                  .then(() => toast.success(t("cmd_new_conversation")))
              }
              onOpenSettings={openSettings}
            />
          )}
          {isChatCollapsedDesktop && (
            <ChatCollapsedRail
              isStreaming={isStreaming}
              peekOpen={chatPeekOpen}
              browserActive={browserActivity.active}
              onExpand={restoreChatLayout}
              onTogglePeek={() => setChatPeekOpen(!chatPeekOpen)}
            />
          )}
          <ResizablePanelGroup
            direction="horizontal"
            autoSaveId="hermos-layout"
            ref={panelGroupRef}
            className="flex-1 min-w-0 h-full"
          >
            {!isMobile && !sidebarCollapsed && (
              <>
                <ResizablePanel id="sidebar" order={1} defaultSize={25} minSize={12} maxSize={70} className="min-w-0 md:min-w-[260px] md:max-w-[750px]">
                  <ErrorBoundary fallbackTitle="Sidebar encountered an error">
                    <Sidebar
                      onOpenSettings={openSettings}
                      onOpenCommand={openCommand}
                    />
                  </ErrorBoundary>
                </ResizablePanel>
                <ResizableHandle
                  withHandle
                  onDoubleClick={resetPanelLayout}
                  onDragging={(dragging) => {
                    if (!dragging) {
                      const st = useAppStore.getState();
                      if (st.browserActivity.active || st.chatLayoutMode !== "normal") {
                        st.setUserPinnedChatLayout(true);
                      }
                    }
                  }}
                />
              </>
            )}

            <ResizablePanel
              id="main"
              order={2}
              ref={mainPanelRef}
              defaultSize={52}
              minSize={15}
              collapsible
              collapsedSize={0}
              className={cn(
                "min-w-0 transition-[flex-grow,flex-basis] duration-200 ease-out",
                isChatCollapsedDesktop && "overflow-hidden",
              )}
            >
              <React.Activity mode={isChatCollapsedDesktop ? "hidden" : "visible"}>
                <ErrorBoundary fallbackTitle="Chat View encountered an error">
                  <ChatView />
                </ErrorBoundary>
              </React.Activity>
            </ResizablePanel>

            {!isMobile && !rightCollapsed && (
              <>
                <ResizableHandle
                  withHandle
                  onDoubleClick={resetPanelLayout}
                  onDragging={(dragging) => {
                    if (!dragging) {
                      const st = useAppStore.getState();
                      if (st.browserActivity.active || st.chatLayoutMode !== "normal") {
                        st.setUserPinnedChatLayout(true);
                      }
                    }
                  }}
                  className={isChatCollapsedDesktop ? "w-0 border-0 opacity-0 pointer-events-none" : undefined}
                />
                <ResizablePanel
                  id="right-panel"
                  order={3}
                  ref={rightPanelRef}
                  defaultSize={23}
                  minSize={18}
                  maxSize={100}
                  className="min-w-0 md:min-w-[280px] transition-[flex-grow,flex-basis] duration-200 ease-out"
                >
                  <ErrorBoundary fallbackTitle="Panel encountered an error">
                    <RightPanel />
                  </ErrorBoundary>
                </ResizablePanel>
              </>
            )}
          </ResizablePanelGroup>
          {!isMobile && rightCollapsed && (
            <RightPanelRail
              activeTab={rightPanelTab}
              onPick={(tab) => {
                setRightPanelTab(tab);
                setRightPanelOpen(true);
              }}
            />
          )}

          {isChatCollapsedDesktop && chatPeekOpen && (
            <ChatPeekDrawer
              isStreaming={isStreaming}
              sidebarCollapsed={sidebarCollapsed}
              onExpand={restoreChatLayout}
              onClose={() => setChatPeekOpen(false)}
            />
          )}

          {isMobile && !sidebarCollapsed && (
            <MobileDrawer
              ariaLabel={t("show_sidebar")}
              onClose={closeSidebar}
              panelClassName="h-full w-[min(320px,85vw)] bg-sidebar shadow-xl border-e"
            >
              <ErrorBoundary fallbackTitle="Sidebar encountered an error">
                <Sidebar
                  onNavigate={closeSidebar}
                  onOpenSettings={openSettings}
                  onOpenCommand={openCommand}
                />
              </ErrorBoundary>
            </MobileDrawer>
          )}

          {isMobile && !rightCollapsed && (
            <MobileDrawer
              ariaLabel={t("show_right_panel")}
              onClose={closeRightPanel}
              containerClassName="justify-end"
              panelClassName="flex h-full w-[min(380px,92vw)] flex-col bg-card shadow-xl border-s"
            >
              <div className="flex items-center justify-end border-b px-2 py-1 shrink-0">
                <Button
                  variant="ghost"
                  size="sm"
                  className="size-7 p-0"
                  onClick={closeRightPanel}
                  aria-label={t("close")}
                >
                  <X className="size-4" />
                </Button>
              </div>
              <div className="flex-1 min-h-0">
                <ErrorBoundary fallbackTitle="Panel encountered an error">
                  <RightPanel />
                </ErrorBoundary>
              </div>
            </MobileDrawer>
          )}
        </div>
        <div className="shrink-0">
          <ErrorBoundary fallbackTitle="Status bar encountered an error">
            <StatusBar />
          </ErrorBoundary>
        </div>
        <ErrorBoundary fallbackTitle="Task progress encountered an error">
          <TaskProgress />
        </ErrorBoundary>
        <ErrorBoundary fallbackTitle="Settings encountered an error">
          <SettingsDialog
            open={settingsOpen}
            onOpenChange={setSettingsOpen}
            tab={settingsTab}
            onTabChange={setSettingsTab}
          />
        </ErrorBoundary>
        {commandLoaded && (
          <ErrorBoundary fallbackTitle="Command palette encountered an error">
            <CommandPalette />
          </ErrorBoundary>
        )}
        {shortcutsLoaded && (
          <ErrorBoundary fallbackTitle="Keyboard shortcuts encountered an error">
            <KeyboardShortcuts />
          </ErrorBoundary>
        )}
        {findInFilesLoaded && (
          <ErrorBoundary fallbackTitle="Find in files encountered an error">
            <FindInFilesPanel />
          </ErrorBoundary>
        )}
        {miniBarOpen && (
          <ErrorBoundary fallbackTitle="Computer bar encountered an error">
            <ComputerMiniBar onClose={() => setMiniBarOpen(false)} />
          </ErrorBoundary>
        )}
      </div>
    </TooltipProvider>
  );
}

/* ------------------------------ Sidebar rail ------------------------------ */

function SidebarRail({
  onExpand,
  onNewChat,
  onOpenSettings,
}: {
  onExpand: () => void;
  onNewChat: () => void;
  onOpenSettings: () => void;
}) {
  const { t } = useTranslation();
  return (
    <aside
      className="flex h-full shrink-0 flex-col items-center gap-1 border-e bg-sidebar py-2"
      style={{ width: `${RAIL_WIDTH_PX}px` }}
      aria-label={t("sidebar_collapsed_aria")}
    >
      <button
        type="button"
        onClick={onExpand}
        className="flex size-9 items-center justify-center rounded-md hover:bg-sidebar-accent/60 transition-colors"
        aria-label={t("show_sidebar")}
      >
        <HermOSLogo size={24} />
      </button>
      <div className="my-1 h-px w-6 bg-sidebar-border" />
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="size-9"
            onClick={onNewChat}
            aria-label={t("new_conversation")}
          >
            <Plus className="size-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="right">{t("new_conversation")} ({isMacPlatform() ? "⌘" : "Ctrl+"}N)</TooltipContent>
      </Tooltip>
      <div className="flex-1" />
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="size-9"
            onClick={onOpenSettings}
            aria-label={t("settings")}
          >
            <SettingsIcon className="size-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="right">{t("settings")} ({isMacPlatform() ? "⌘" : "Ctrl+"},)</TooltipContent>
      </Tooltip>
    </aside>
  );
}

/* ------------------------------ Right panel rail ------------------------------ */

function SubagentRailBadge() {
  const runningCount = useAppStore(
    (s) =>
      s.subagents.filter(
        (x) =>
          x.status === "running" ||
          x.status === "pending" ||
          x.status === "awaiting_permission",
      ).length,
  );
  if (runningCount === 0) return null;
  return (
    <span className="absolute -top-0.5 -end-0.5 flex size-3.5 items-center justify-center rounded-full bg-brand text-[10px] font-mono font-semibold text-brand-foreground leading-none shadow-2xs animate-pulse">
      {runningCount > 9 ? "9+" : runningCount}
    </span>
  );
}

function RightPanelRail({
  activeTab,
  onPick,
}: {
  activeTab: RightPanelTab;
  onPick: (t: RightPanelTab) => void;
}) {
  const { t } = useTranslation();
  return (
    <aside
      className="flex h-full shrink-0 flex-col items-center gap-0.5 border-s bg-card py-2 overflow-y-auto"
      style={{ width: `${RAIL_WIDTH_PX}px` }}
      aria-label={t("tools_panel_collapsed_aria")}
    >
      {RIGHT_PANEL_TABS.map((item) => {
        const Icon = item.icon;
        const active = item.value === activeTab;
        const label = t(item.value);
        return (
          <Tooltip key={item.value}>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={() => onPick(item.value)}
                className={cn(
                  "flex size-9 items-center justify-center rounded-md transition-colors",
                  active
                    ? "bg-brand/10 text-brand"
                    : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                )}
                aria-label={`${label} (${t("expand_panel")})`}
              >
                <span className="relative">
                  <Icon className="size-4" />
                  {item.value === "subagents" && <SubagentRailBadge />}
                </span>
              </button>
            </TooltipTrigger>
            <TooltipContent side="left">{label}</TooltipContent>
          </Tooltip>
        );
      })}
    </aside>
  );
}

/* ------------------------ Mobile overlay drawer ------------------------- */

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function MobileDrawer({
  ariaLabel,
  onClose,
  containerClassName,
  panelClassName,
  children,
}: {
  ariaLabel: string;
  onClose: () => void;
  containerClassName?: string;
  panelClassName: string;
  children: React.ReactNode;
}) {
  const panelRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = panelRef.current;
    if (panel) {
      const focusables = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      (focusables[0] ?? panel).focus();
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || !panel) return;
      const focusables = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      if (focusables.length === 0) {
        e.preventDefault();
        panel.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first || !panel.contains(document.activeElement)) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !panel.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus();
      }
    };
  }, []);

  return (
    <div
      className={cn("fixed inset-0 z-40 flex", containerClassName)}
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
    >
      <div
        aria-hidden="true"
        className="fixed inset-0 bg-black/40 backdrop-blur-[1px]"
        onClick={onClose}
      />
      <div ref={panelRef} tabIndex={-1} className={cn("relative z-10 outline-none", panelClassName)}>
        {children}
      </div>
    </div>
  );
}

/* ------------------------ Chat collapsed rail & peek ------------------------ */

function ChatCollapsedRail({
  isStreaming,
  peekOpen,
  browserActive,
  onExpand,
  onTogglePeek,
}: {
  isStreaming: boolean;
  peekOpen: boolean;
  browserActive: boolean;
  onExpand: () => void;
  onTogglePeek: () => void;
}) {
  const { t } = useTranslation();
  const lastMsgSignature = useAppStore((s) => {
    const last = s.messages[s.messages.length - 1];
    return `${s.activeConversationId ?? ""}:${s.messages.length}:${last?.id ?? ""}:${last?.content?.length ?? 0}`;
  });
  const [hasUnread, setHasUnread] = React.useState(false);
  const lastSeenSigRef = React.useRef(lastMsgSignature);
  React.useEffect(() => {
    if (peekOpen) {
      lastSeenSigRef.current = lastMsgSignature;
      setHasUnread(false);
      return;
    }
    if (lastMsgSignature !== lastSeenSigRef.current) {
      lastSeenSigRef.current = lastMsgSignature;
      setHasUnread(true);
    }
  }, [lastMsgSignature, peekOpen]);

  const peekLabel = peekOpen ? t("close_chat_peek") : t("open_chat_peek");
  return (
    <aside
      className="flex h-full shrink-0 flex-col items-center gap-1.5 border-e bg-sidebar/80 py-2"
      style={{ width: `${CHAT_RAIL_WIDTH_PX}px` }}
      aria-label={t("chat_collapsed_aria")}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="size-8"
            onClick={onExpand}
            aria-label={t("expand")}
          >
            <Maximize2 className="size-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="right">{t("expand")}</TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant={peekOpen ? "secondary" : "ghost"}
            size="icon"
            className="relative size-8"
            onClick={onTogglePeek}
            aria-label={peekLabel}
            aria-expanded={peekOpen}
            aria-pressed={peekOpen}
          >
            <MessageSquare className={cn("size-4", isStreaming && "text-brand")} />
            {isStreaming && (
              <span className="absolute top-1 end-1 size-2 rounded-full bg-brand animate-pulse" />
            )}
            {!isStreaming && hasUnread && (
              <span className="absolute top-1 end-1 size-2 rounded-full bg-brand" />
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="right">
          {peekLabel}
        </TooltipContent>
      </Tooltip>

      <div className="flex-1" />

      {browserActive && (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="flex size-7 items-center justify-center rounded-md bg-brand/10 text-brand">
              <Globe className="size-3.5 animate-pulse" />
            </span>
          </TooltipTrigger>
          <TooltipContent side="right">{t("browser")}</TooltipContent>
        </Tooltip>
      )}
    </aside>
  );
}

function ChatPeekDrawer({
  isStreaming,
  sidebarCollapsed,
  onExpand,
  onClose,
}: {
  isStreaming: boolean;
  sidebarCollapsed: boolean;
  onExpand: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { stream, stop } = useChatStreamActions();
  const messages = useAppStore((s) => s.messages);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const selectedProvider = useAppStore((s) => s.selectedProvider);
  const selectedModel = useAppStore((s) => s.selectedModel);
  const composerMode = useAppStore((s) => s.composerMode);
  const systemPrompt = useAppStore((s) => s.systemPrompt);
  const mcpServers = useAppStore((s) => s.mcpServers);
  const resolvePermissionPrompt = useAppStore((s) => s.resolvePermissionPrompt);
  const resolveQuestionPrompt = useAppStore((s) => s.resolveQuestionPrompt);
  const permissionPrompt = useAppStore((s) =>
    s.activeConversationId
      ? s.permissionPromptsByConversation[s.activeConversationId] ?? s.permissionPrompt
      : s.permissionPrompt,
  );
  const questionPrompt = useAppStore((s) =>
    s.activeConversationId
      ? s.questionPromptsByConversation[s.activeConversationId] ?? null
      : s.questionPrompt,
  );

  const [draft, setDraft] = React.useState("");
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const recentMessages = React.useMemo(() => messages.slice(-6), [messages]);
  const [sidebarWidthPx, setSidebarWidthPx] = React.useState(0);

  React.useLayoutEffect(() => {
    if (sidebarCollapsed) {
      setSidebarWidthPx(0);
      return;
    }
    const sidebarEl = document.querySelector<HTMLElement>('[data-panel-id="sidebar"]');
    if (!sidebarEl) return;
    const updateWidth = () => {
      const w = sidebarEl.getBoundingClientRect().width;
      setSidebarWidthPx(w > 0 ? Math.round(w) : 0);
    };
    updateWidth();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(updateWidth);
    ro.observe(sidebarEl);
    return () => ro.disconnect();
  }, [sidebarCollapsed]);

  React.useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [recentMessages]);

  const sendQuick = async () => {
    const value = draft.trim();
    if (!value) return;
    setDraft("");
    const st = useAppStore.getState();
    let convId = activeConversationId;
    if (!convId) {
      await st.createConversation();
      convId = useAppStore.getState().activeConversationId;
    }
    if (!convId) return;
    const realConvId = await st.ensureRealConversation(convId);
    if (!realConvId) return;
    const currentState = useAppStore.getState();
    const convStreaming =
      currentState.streamingStateByConversation[realConvId]?.isStreaming ?? isStreaming;
    if (convStreaming) {
      const messageId = crypto.randomUUID();
      currentState.appendUserMessage({
        id: messageId,
        role: "user",
        content: value,
        createdAt: new Date().toISOString(),
      });
      try {
        await apiPost("/api/agents/chat/queue", {
          conversationId: realConvId,
          message: value,
          messageId,
        });
      } catch {
        useAppStore.getState().removeMessage(messageId, realConvId);
        setDraft(value);
        toast.error(t("failed_queue_message"));
      }
      return;
    }
    await stream(
      {
        conversationId: realConvId,
        message: value,
        provider: selectedProvider,
        model: selectedModel,
        mode: composerMode,
        systemPrompt,
        thinkingLevel: currentState.thinkingLevel as import("@/lib/reasoning").ThinkingLevel,
        mcpServerIds: mcpServers.filter((s) => s.status === "connected").map((s) => s.id),
        ...(currentState.enabledTools.length > 0 ? { enabledTools: currentState.enabledTools } : {}),
        contextConfig: currentState.contextConfig,
      },
      value,
    );
  };

  return (
    <section
      aria-label={t("chat_peek")}
      data-state="open"
      data-testid="chat-peek-drawer"
      style={
        !sidebarCollapsed && sidebarWidthPx > 0
          ? { insetInlineStart: `${CHAT_RAIL_WIDTH_PX + sidebarWidthPx + 8}px` }
          : undefined
      }
      className={cn(
        "absolute top-2 bottom-2 z-30 flex flex-col rounded-xl border bg-background/95 backdrop-blur-md shadow-xl overflow-hidden",
        sidebarCollapsed
          ? "start-[100px] w-[min(420px,calc(100vw-7rem))]"
          : "start-[max(calc(25%+52px),312px)] w-[min(420px,calc(100vw-22rem))]",
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b bg-card/80 px-3 py-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Eye className="size-3.5 text-brand shrink-0" />
          <span className="text-xs font-semibold truncate">{t("conversations")}</span>
          {isStreaming && (
            <span className="inline-flex items-center gap-1 rounded-full bg-brand/10 px-1.5 py-0.5 text-[10px] font-mono text-brand">
              <span className="size-1.5 rounded-full bg-brand animate-pulse" />
              {t("running")}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <Button
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-[11px] gap-1"
            onClick={onExpand}
            aria-label={t("expand")}
          >
            <Maximize2 className="size-3" />
            {t("expand")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="size-6 p-0"
            onClick={onClose}
            aria-label={t("close")}
          >
            <X className="size-3.5" />
          </Button>
        </div>
      </div>

      <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto p-3 space-y-3">
        {recentMessages.length === 0 ? (
          <p className="py-8 text-center text-xs text-muted-foreground">
            {t("no_conversations")}
          </p>
        ) : (
          recentMessages.map((msg) => (
            <div
              key={msg.id}
              className={cn(
                "rounded-lg border px-2.5 py-2 text-xs",
                msg.role === "user" ? "bg-card" : "bg-background/60 border-border/50",
              )}
            >
              <MessageRenderer message={msg} variant="subagent" />
            </div>
          ))
        )}
      </div>

      {(() => {
        const showPermissionPrompt = Boolean(
          permissionPrompt &&
            (!permissionPrompt.conversationId || permissionPrompt.conversationId === activeConversationId),
        );
        const showQuestionPrompt = Boolean(
          !showPermissionPrompt &&
            questionPrompt &&
            (!questionPrompt.conversationId || questionPrompt.conversationId === activeConversationId),
        );

        if (showPermissionPrompt && permissionPrompt) {
          return (
            <div
              data-testid="chat-peek-prompt-wrapper"
              className="border-t p-2 shrink-0 min-h-0 max-h-[70%] overflow-y-auto"
            >
              <PermissionPromptCard
                prompt={permissionPrompt}
                onResolve={(decision, opts) => resolvePermissionPrompt(permissionPrompt.id, decision, opts)}
              />
            </div>
          );
        }

        if (showQuestionPrompt && questionPrompt) {
          return (
            <div
              data-testid="chat-peek-prompt-wrapper"
              className="border-t p-2 shrink-0 min-h-0 max-h-[70%] overflow-y-auto"
            >
              <QuestionPromptCard
                key={questionPrompt.id}
                prompt={questionPrompt}
                onResolve={(answer) => resolveQuestionPrompt(questionPrompt.id, answer)}
              />
            </div>
          );
        }

        return null;
      })()}

      <div className="flex items-center gap-1.5 border-t bg-card/60 p-2 shrink-0">
        <Input
          data-chat-peek-input="true"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void sendQuick();
            }
          }}
          placeholder={t("type_message")}
          className="h-7 text-xs flex-1"
          aria-label={t("type_message")}
        />
        {isStreaming ? (
          <div className="flex items-center gap-1 shrink-0">
            {draft.trim().length > 0 && (
              <Button
                size="sm"
                className="size-7 p-0 bg-brand text-brand-foreground hover:bg-brand/90"
                onClick={() => void sendQuick()}
                aria-label={t("queue_message")}
                title={t("queue_message")}
              >
                <SendHorizonal className="size-3.5" />
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              className="size-7 p-0 text-rose-500 hover:bg-rose-500/10"
              onClick={() => stop(activeConversationId ?? undefined)}
              aria-label={t("stop_agent")}
            >
              <Square className="size-3.5 fill-rose-500" />
            </Button>
          </div>
        ) : (
          <Button
            size="sm"
            className="size-7 p-0 bg-brand text-brand-foreground hover:bg-brand/90"
            onClick={() => void sendQuick()}
            disabled={!draft.trim()}
            aria-label={t("send_message")}
          >
            <Send className="size-3.5" />
          </Button>
        )}
      </div>
    </section>
  );
}
