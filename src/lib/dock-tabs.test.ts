import { describe, it, expect } from "vitest";
import {
  LAUNCHER_TAB_ID,
  MAX_DOCK_TABS,
  browserDockTabId,
  createBrowserDockTab,
  createDockTabForPanel,
  createFileDockTab,
  createMediaDockTab,
  createSubagentDockTab,
  deriveBrowserTabTitle,
  fileDockTabId,
  isMediaFilePath,
  mediaDockTabId,
  mergeScopedDockTabs,
  panelDockScope,
  panelDockTabId,
  removeDockTab,
  shouldAutoFocusBrowserTab,
  subagentDockTabId,
  tabToRightPanelTab,
  upsertDockTab,
  type DockTab,
} from "./dock-tabs";

describe("dock-tabs helpers and scope rules", () => {
  it("assigns project vs conversation scope cleanly and merges without duplicates", () => {
    expect(panelDockScope("files")).toBe("project");
    expect(panelDockScope("terminal")).toBe("project");
    expect(panelDockScope("git")).toBe("project");
    expect(panelDockScope("browser")).toBe("conversation");
    expect(panelDockScope("subagents")).toBe("conversation");
    expect(panelDockScope("artifacts")).toBe("conversation");

    const fileTab = createFileDockTab("src/app/page.tsx");
    const termTab = createDockTabForPanel("terminal");
    const browserTab = createBrowserDockTab({ sessionKey: "sa:sub-1", url: "https://example.com" });
    const subTab = createSubagentDockTab("sub-1", "Researcher");

    // Deliberately pass duplicate + wrong-scope entries to verify filtering & dedup
    const merged = mergeScopedDockTabs(
      [termTab, fileTab, termTab, browserTab],
      [subTab, browserTab, fileTab, subTab],
    );
    expect(merged.map((t) => t.id)).toEqual([
      panelDockTabId("terminal"),
      fileDockTabId("src/app/page.tsx"),
      subagentDockTabId("sub-1"),
      browserDockTabId("sa:sub-1"),
    ]);
  });

  it("derives browser dock ids and titles cleanly", () => {
    expect(browserDockTabId()).toBe(panelDockTabId("browser"));
    expect(browserDockTabId("default")).toBe(panelDockTabId("browser"));
    expect(browserDockTabId("  sa:sub-9  ")).toBe("browser:sa:sub-9");

    expect(deriveBrowserTabTitle("https://google.com/search?q=test", "Google Search")).toBe("Google Search");
    expect(deriveBrowserTabTitle("https://localhost:5173/app", "about:blank")).toBe("localhost:5173");
    expect(deriveBrowserTabTitle("about:blank", "", "Subagent Browser")).toBe("Subagent Browser");
    expect(deriveBrowserTabTitle("https://example.com", "A Very Long Page Title Exceeding Limit")).toBe(
      "A Very Long Page Title ...",
    );

    const subBrowser = createBrowserDockTab({
      sessionKey: "sa:1",
      actorSource: "subagent",
    });
    expect(subBrowser.title).toBe("Subagent Browser");
    expect(subBrowser.scope).toBe("conversation");
    expect(subBrowser.sessionKey).toBe("sa:1");
  });

  it("upserts tabs idempotently and evicts oldest non-busy tab at MAX_DOCK_TABS", () => {
    const initial = [createDockTabForPanel("files")];
    const same = upsertDockTab(initial, createDockTabForPanel("files"));
    expect(same).toBe(initial);

    let tabs: DockTab[] = [];
    for (let i = 0; i < MAX_DOCK_TABS; i++) {
      tabs = upsertDockTab(
        tabs,
        createBrowserDockTab({
          sessionKey: `s-${i}`,
          url: `https://example-${i}.com`,
          busy: i === 0, // Tab 0 is busy and must not be evicted first
        }),
      );
    }
    expect(tabs).toHaveLength(MAX_DOCK_TABS);

    tabs = upsertDockTab(
      tabs,
      createBrowserDockTab({ sessionKey: "s-extra", url: "https://extra.com" }),
    );
    expect(tabs).toHaveLength(MAX_DOCK_TABS);
    expect(tabs.some((t) => t.sessionKey === "s-0")).toBe(true);
    expect(tabs.some((t) => t.sessionKey === "s-1")).toBe(false);
    expect(tabs.some((t) => t.sessionKey === "s-extra")).toBe(true);
  });

  it("protects activeTabId and dirty file tabs during MAX_DOCK_TABS eviction", () => {
    const tabs: DockTab[] = [];
    for (let i = 0; i < MAX_DOCK_TABS; i++) {
      tabs.push(createFileDockTab(`src/file-${i}.ts`));
    }
    const next = upsertDockTab(tabs, createFileDockTab("src/new.ts"), {
      activeTabId: fileDockTabId("src/file-0.ts"),
      dirtyFilePaths: ["src/file-1.ts"],
    });
    expect(next).toHaveLength(MAX_DOCK_TABS);
    expect(next.some((t) => t.filePath === "src/file-0.ts")).toBe(true);
    expect(next.some((t) => t.filePath === "src/file-1.ts")).toBe(true);
    expect(next.some((t) => t.filePath === "src/file-2.ts")).toBe(false);
    expect(next.some((t) => t.filePath === "src/new.ts")).toBe(true);
  });

  it("removes tabs and falls back to adjacent tab or LAUNCHER_TAB_ID when empty", () => {
    const t1 = createDockTabForPanel("files");
    const t2 = createDockTabForPanel("terminal");
    const t3 = createBrowserDockTab({ sessionKey: "tab-1" });

    // Closing an inactive tab preserves activeDockTabId
    const res1 = removeDockTab([t1, t2, t3], t2.id, t1.id);
    expect(res1.tabs.map((t) => t.id)).toEqual([t2.id, t3.id]);
    expect(res1.nextActiveId).toBe(t2.id);

    // Closing the active tab picks the adjacent tab
    const res2 = removeDockTab(res1.tabs, t2.id, t2.id);
    expect(res2.tabs.map((t) => t.id)).toEqual([t3.id]);
    expect(res2.nextActiveId).toBe(t3.id);

    // Closing the final remaining tab opens LAUNCHER_TAB_ID
    const res3 = removeDockTab(res2.tabs, t3.id, t3.id);
    expect(res3.tabs).toEqual([]);
    expect(res3.nextActiveId).toBe(LAUNCHER_TAB_ID);
  });

  it("maps dock tabs back to RightPanelTab cleanly", () => {
    expect(tabToRightPanelTab(createBrowserDockTab({ sessionKey: "sa:1" }))).toBe("browser");
    expect(tabToRightPanelTab(createSubagentDockTab("sa-1", "Worker"))).toBe("subagents");
    expect(tabToRightPanelTab(createFileDockTab("src/index.ts"))).toBe("files");
    expect(tabToRightPanelTab(createDockTabForPanel("problems"))).toBe("problems");
    expect(tabToRightPanelTab(null, "git")).toBe("git");
  });

  it("enforces anti-focus-steal rules for terminal, file tabs, and parallel subagents", () => {
    const terminalTab = createDockTabForPanel("terminal");
    const fileTab = createFileDockTab("src/app/page.tsx");
    const filesPanelTab = createDockTabForPanel("files");
    const launcherTab: DockTab = {
      id: LAUNCHER_TAB_ID,
      kind: "launcher",
      scope: "conversation",
      title: "New Tab",
    };

    // Never interrupt active terminal or file tab (for either agent or subagent)
    expect(
      shouldAutoFocusBrowserTab({
        rightPanelOpen: true,
        activeTab: terminalTab,
        activePanelTab: "terminal",
        source: "agent",
        targetTabId: "browser:conv:1",
      }),
    ).toBe(false);
    expect(
      shouldAutoFocusBrowserTab({
        rightPanelOpen: true,
        activeTab: fileTab,
        activePanelTab: "files",
        source: "agent",
        targetTabId: "browser:conv:1",
      }),
    ).toBe(false);
    expect(
      shouldAutoFocusBrowserTab({
        rightPanelOpen: true,
        activeTab: terminalTab,
        activePanelTab: "terminal",
        source: "subagent",
        targetTabId: "browser:sa:1",
      }),
    ).toBe(false);

    // Parallel subagents run in background without stealing any open user tab
    expect(
      shouldAutoFocusBrowserTab({
        rightPanelOpen: true,
        activeTab: filesPanelTab,
        activePanelTab: "files",
        source: "subagent",
        targetTabId: "browser:sa:1",
      }),
    ).toBe(false);
    expect(
      shouldAutoFocusBrowserTab({
        rightPanelOpen: true,
        activeTab: createBrowserDockTab({ sessionKey: "sa:1" }),
        activePanelTab: "browser",
        source: "subagent",
        targetTabId: "browser:sa:2",
      }),
    ).toBe(false);

    // Opens cleanly when right panel was collapsed, or when user is on Launcher, or when already viewing target tab
    expect(
      shouldAutoFocusBrowserTab({
        rightPanelOpen: false,
        activeTab: terminalTab,
        activePanelTab: "terminal",
        source: "subagent",
        targetTabId: "browser:sa:1",
      }),
    ).toBe(true);
    expect(
      shouldAutoFocusBrowserTab({
        rightPanelOpen: true,
        activeTab: launcherTab,
        activePanelTab: "files",
        source: "subagent",
        targetTabId: "browser:sa:1",
      }),
    ).toBe(true);
    expect(
      shouldAutoFocusBrowserTab({
        rightPanelOpen: true,
        activeTab: createBrowserDockTab({ sessionKey: "sa:1" }),
        activePanelTab: "browser",
        source: "subagent",
        targetTabId: "browser:sa:1",
      }),
    ).toBe(true);

    // Never steal focus when user dismissed the panel, pinned layout, or is typing in composer
    expect(
      shouldAutoFocusBrowserTab({
        rightPanelOpen: false,
        activeTab: terminalTab,
        activePanelTab: "terminal",
        source: "agent",
        targetTabId: "browser:conv:1",
        rightPanelDismissed: true,
      }),
    ).toBe(false);
    expect(
      shouldAutoFocusBrowserTab({
        rightPanelOpen: true,
        activeTab: filesPanelTab,
        activePanelTab: "files",
        source: "agent",
        targetTabId: "browser:conv:1",
        userPinnedLayout: true,
      }),
    ).toBe(false);
    expect(
      shouldAutoFocusBrowserTab({
        rightPanelOpen: false,
        activeTab: filesPanelTab,
        activePanelTab: "files",
        source: "agent",
        targetTabId: "browser:conv:1",
        composerFocused: true,
      }),
    ).toBe(false);
  });

  it("classifies media formats (.jpg, .jpeg, .png, .webp, .avif, .svg) and scopes media tabs cleanly", () => {
    for (const ext of ["jpg", "jpeg", "PNG", "webp", "gif", "bmp", "ico", "avif", "svg"]) {
      expect(isMediaFilePath(`assets/sample.${ext}`)).toBe(true);
    }
    expect(isMediaFilePath("src/index.ts")).toBe(false);

    const wsMedia = createMediaDockTab({
      src: "/api/workspace/file?raw=true&path=assets%2Fbanner.jpg",
      title: "banner.jpg",
      filePath: "assets/banner.jpg",
      mimeType: "image/jpeg",
    });
    expect(wsMedia.id).toBe(mediaDockTabId("assets/banner.jpg"));
    expect(wsMedia.kind).toBe("media");
    expect(wsMedia.scope).toBe("project");

    const uploadMedia = createMediaDockTab({
      key: "att:u1",
      src: "/api/attachments/u1",
      title: "upload.jpeg",
      mimeType: "image/jpeg",
      sizeBytes: 1024,
    });
    expect(uploadMedia.id).toBe(mediaDockTabId("att:u1"));
    expect(uploadMedia.scope).toBe("conversation");
    expect(tabToRightPanelTab(uploadMedia, "terminal")).toBe("terminal");
  });
});
