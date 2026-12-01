import type { RightPanelTab } from "@/stores/app-store";

export type DockTabKind = "panel" | "browser" | "file" | "media" | "subagent" | "launcher";
export type DockTabScope = "project" | "conversation";

export const MEDIA_FILE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|ico|avif|svg)$/i;

export function isMediaFilePath(filePath: string): boolean {
  return MEDIA_FILE_EXT_RE.test(filePath.trim());
}

export interface DockTab {
  id: string;
  kind: DockTabKind;
  scope: DockTabScope;
  title: string;
  panel?: RightPanelTab;
  sessionKey?: string;
  initialUrl?: string;
  url?: string;
  filePath?: string;
  mediaSrc?: string;
  mimeType?: string;
  sizeBytes?: number;
  subagentId?: string;
  busy?: boolean;
  dirty?: boolean;
  actorSource?: "user" | "agent" | "subagent" | null;
}

export interface UpsertDockTabOptions {
  activeTabId?: string | null;
  dirtyFilePaths?: ReadonlySet<string> | readonly string[];
}

export const LAUNCHER_TAB_ID = "launcher";
export const MAX_DOCK_TABS = 24;

const CONVERSATION_SCOPED_PANELS: ReadonlySet<RightPanelTab> = new Set([
  "artifacts",
  "subagents",
  "browser",
]);

const DEFAULT_PANEL_TITLES: Record<RightPanelTab, string> = {
  files: "Files",
  artifacts: "Artifacts",
  outline: "Outline",
  mcp: "MCP",
  plugins: "Plugins",
  skills: "Skills",
  terminal: "Terminal",
  browser: "Browser",
  office: "Office",
  subagents: "Subagents",
  git: "Git",
  problems: "Problems",
};

export function panelDockScope(panel: RightPanelTab): DockTabScope {
  return CONVERSATION_SCOPED_PANELS.has(panel) ? "conversation" : "project";
}

export function panelDockTabId(panel: RightPanelTab): string {
  return `panel:${panel}`;
}

export function browserDockTabId(sessionKey?: string | null): string {
  const trimmed = sessionKey?.trim();
  if (!trimmed || trimmed === "default") return panelDockTabId("browser");
  return `browser:${trimmed}`;
}

export function fileDockTabId(filePath: string): string {
  return `file:${filePath}`;
}

export function mediaDockTabId(key: string): string {
  return `media:${key}`;
}

export function subagentDockTabId(subagentId: string): string {
  return `subagent:${subagentId}`;
}

export function baseFileName(filePath: string): string {
  const parts = filePath.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] ?? filePath;
}

export function deriveBrowserTabTitle(
  url?: string | null,
  pageTitle?: string | null,
  fallback = "Browser",
): string {
  const cleanTitle = pageTitle?.trim();
  if (cleanTitle && cleanTitle !== "about:blank") {
    return cleanTitle.length > 26 ? `${cleanTitle.slice(0, 23)}...` : cleanTitle;
  }
  const rawUrl = url?.trim();
  if (rawUrl && rawUrl !== "about:blank") {
    try {
      const parsed = new URL(rawUrl);
      const host = parsed.host || parsed.hostname;
      if (host) return host.length > 26 ? `${host.slice(0, 23)}...` : host;
    } catch {
      return rawUrl.length > 26 ? `${rawUrl.slice(0, 23)}...` : rawUrl;
    }
  }
  return fallback;
}

export function createDockTabForPanel(panel: RightPanelTab, title?: string): DockTab {
  if (panel === "browser") {
    return {
      id: panelDockTabId("browser"),
      kind: "browser",
      scope: "conversation",
      title: title ?? DEFAULT_PANEL_TITLES.browser,
      panel: "browser",
    };
  }
  return {
    id: panelDockTabId(panel),
    kind: "panel",
    scope: panelDockScope(panel),
    title: title ?? DEFAULT_PANEL_TITLES[panel] ?? panel,
    panel,
  };
}

export function createBrowserDockTab(opts: {
  sessionKey?: string | null;
  url?: string | null;
  initialUrl?: string | null;
  title?: string | null;
  busy?: boolean;
  actorSource?: "user" | "agent" | "subagent" | null;
}): DockTab {
  const cleanKey = opts.sessionKey?.trim() || undefined;
  const id = browserDockTabId(cleanKey);
  const title = deriveBrowserTabTitle(
    opts.url ?? opts.initialUrl,
    opts.title,
    opts.actorSource === "subagent" ? "Subagent Browser" : "Browser",
  );
  return {
    id,
    kind: "browser",
    scope: "conversation",
    title,
    panel: "browser",
    ...(cleanKey && cleanKey !== "default" ? { sessionKey: cleanKey } : {}),
    ...(opts.initialUrl ? { initialUrl: opts.initialUrl } : {}),
    ...(opts.url ? { url: opts.url } : {}),
    ...(opts.busy !== undefined ? { busy: opts.busy } : {}),
    ...(opts.actorSource !== undefined ? { actorSource: opts.actorSource } : {}),
  };
}

export function createFileDockTab(filePath: string): DockTab {
  return {
    id: fileDockTabId(filePath),
    kind: "file",
    scope: "project",
    title: baseFileName(filePath),
    panel: "files",
    filePath,
  };
}

export function createMediaDockTab(opts: {
  key?: string;
  src: string;
  title: string;
  filePath?: string;
  mimeType?: string;
  sizeBytes?: number;
  scope?: DockTabScope;
}): DockTab {
  const dedupKey = opts.key?.trim() || opts.filePath?.trim() || opts.src.slice(0, 120);
  const rawTitle = opts.title.trim() || "Media";
  const inferredScope: DockTabScope =
    opts.scope ??
    (opts.filePath &&
    !opts.src.startsWith("/api/attachments/") &&
    !opts.src.startsWith("data:")
      ? "project"
      : "conversation");
  return {
    id: mediaDockTabId(dedupKey),
    kind: "media",
    scope: inferredScope,
    title: rawTitle.length > 26 ? `${rawTitle.slice(0, 23)}...` : rawTitle,
    mediaSrc: opts.src,
    ...(opts.filePath ? { filePath: opts.filePath } : {}),
    ...(opts.mimeType ? { mimeType: opts.mimeType } : {}),
    ...(opts.sizeBytes !== undefined ? { sizeBytes: opts.sizeBytes } : {}),
  };
}

export function createSubagentDockTab(subagentId: string, name?: string | null): DockTab {
  const title = name?.trim() || "Subagent";
  return {
    id: subagentDockTabId(subagentId),
    kind: "subagent",
    scope: "conversation",
    title: title.length > 26 ? `${title.slice(0, 23)}...` : title,
    panel: "subagents",
    subagentId,
  };
}

function isTabDirty(
  tab: DockTab,
  dirtyFiles: ReadonlySet<string> | null,
): boolean {
  if (tab.dirty) return true;
  if (tab.kind === "file" && tab.filePath && dirtyFiles?.has(tab.filePath)) {
    return true;
  }
  return false;
}

export function upsertDockTab(
  tabs: DockTab[],
  incoming: DockTab,
  opts?: UpsertDockTabOptions,
): DockTab[] {
  const idx = tabs.findIndex((t) => t.id === incoming.id);
  if (idx >= 0) {
    const existing = tabs[idx];
    const merged: DockTab = {
      ...existing,
      ...incoming,
      title: incoming.title || existing.title,
    };
    if (
      merged.title === existing.title &&
      merged.url === existing.url &&
      merged.mediaSrc === existing.mediaSrc &&
      merged.mimeType === existing.mimeType &&
      merged.sizeBytes === existing.sizeBytes &&
      merged.busy === existing.busy &&
      merged.dirty === existing.dirty &&
      merged.actorSource === existing.actorSource &&
      merged.initialUrl === existing.initialUrl
    ) {
      return tabs;
    }
    const next = tabs.slice();
    next[idx] = merged;
    return next;
  }

  const next = tabs.slice();
  if (next.length >= MAX_DOCK_TABS) {
    const activeTabId = opts?.activeTabId ?? null;
    const dirtyFiles = opts?.dirtyFilePaths
      ? opts.dirtyFilePaths instanceof Set
        ? opts.dirtyFilePaths
        : new Set(opts.dirtyFilePaths)
      : null;

    let evictIdx = next.findIndex(
      (t) =>
        t.id !== incoming.id &&
        t.id !== activeTabId &&
        !t.busy &&
        !isTabDirty(t, dirtyFiles),
    );
    if (evictIdx < 0) {
      evictIdx = next.findIndex(
        (t) => t.id !== incoming.id && t.id !== activeTabId && !isTabDirty(t, dirtyFiles),
      );
    }
    if (evictIdx < 0) {
      evictIdx = next.findIndex((t) => t.id !== incoming.id && t.id !== activeTabId);
    }
    next.splice(evictIdx >= 0 ? evictIdx : 0, 1);
  }
  next.push(incoming);
  return next;
}

export function removeDockTab(
  tabs: DockTab[],
  activeTabId: string | null,
  targetId: string,
): { tabs: DockTab[]; nextActiveId: string | null } {
  const idx = tabs.findIndex((t) => t.id === targetId);
  if (idx < 0) return { tabs, nextActiveId: activeTabId };
  const nextTabs = tabs.filter((t) => t.id !== targetId);
  if (activeTabId !== targetId) {
    return { tabs: nextTabs, nextActiveId: activeTabId };
  }
  if (nextTabs.length === 0) {
    return { tabs: nextTabs, nextActiveId: LAUNCHER_TAB_ID };
  }
  const fallbackIdx = Math.min(idx, nextTabs.length - 1);
  return { tabs: nextTabs, nextActiveId: nextTabs[fallbackIdx]?.id ?? LAUNCHER_TAB_ID };
}

export function mergeScopedDockTabs(projectTabs: DockTab[], conversationTabs: DockTab[]): DockTab[] {
  const seen = new Set<string>();
  const out: DockTab[] = [];
  for (const t of projectTabs) {
    if (t.scope !== "project" || seen.has(t.id)) continue;
    seen.add(t.id);
    out.push(t);
  }
  for (const t of conversationTabs) {
    if (t.scope !== "conversation" || seen.has(t.id)) continue;
    seen.add(t.id);
    out.push(t);
  }
  return out;
}

export function tabToRightPanelTab(
  tab: DockTab | null | undefined,
  fallback: RightPanelTab = "files",
): RightPanelTab {
  if (!tab) return fallback;
  if (tab.kind === "browser") return "browser";
  if (tab.kind === "subagent") return "subagents";
  if (tab.kind === "file") return "files";
  if (tab.kind === "media") return fallback;
  if (tab.kind === "panel" && tab.panel) return tab.panel;
  return fallback;
}

/** True while user keyboard focus sits inside the chat composer or peek input. */
export function isComposerInputFocused(): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement;
  return (
    active instanceof HTMLElement &&
    Boolean(active.closest('[data-composer="true"], [data-chat-peek-input="true"]'))
  );
}

/**
 * Anti-focus-steal heuristic for parallel browser agents:
 * - Never steal focus while the user is actively typing in the composer.
 * - Respect explicit right-panel dismissal or user-pinned layout choices.
 * - Never yank focus away when the user is actively working in Terminal or a File tab.
 * - Background subagents run cleanly in their own Dock tab without interrupting ANY
 *   already-open user tab (unless the right panel was collapsed/closed and not dismissed).
 */
export function shouldAutoFocusBrowserTab(opts: {
  rightPanelOpen: boolean;
  activeTab: DockTab | null | undefined;
  activePanelTab: RightPanelTab;
  source?: "agent" | "subagent" | null;
  targetTabId?: string;
  rightPanelDismissed?: boolean;
  userPinnedLayout?: boolean;
  composerFocused?: boolean;
}): boolean {
  if (opts.composerFocused) return false;
  if (!opts.rightPanelOpen) {
    return !opts.rightPanelDismissed && !opts.userPinnedLayout;
  }
  if (opts.activeTab && opts.targetTabId && opts.activeTab.id === opts.targetTabId) {
    return true;
  }
  if (opts.userPinnedLayout) return false;
  const effectivePanel = opts.activeTab ? tabToRightPanelTab(opts.activeTab, opts.activePanelTab) : opts.activePanelTab;
  if (effectivePanel === "terminal" || opts.activeTab?.kind === "file") {
    return false;
  }
  if (opts.source === "subagent" && opts.activeTab && opts.activeTab.id !== LAUNCHER_TAB_ID) {
    return false;
  }
  return true;
}
