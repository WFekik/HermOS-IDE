// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { TopBar } from "./top-bar";
import { useAppStore } from "@/stores/app-store";
// @ts-ignore
import topBarSource from "./top-bar.tsx?raw";

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
});

afterEach(cleanup);

describe("TopBar Component (Milestone 1)", () => {
  const onToggleSidebarMock = vi.fn();
  const onToggleRightMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      currentUser: {
        id: "desktop-user",
        email: "desktop@hermos.local",
        name: "Local Developer",
        role: "admin",
        provider: "local",
      },
      gitStatus: null,
      activeWorkspace: null,
      activeConversationId: null,
      conversations: [],
    });
  });

  it("renders with required TopBarProps and displays user initials and toggles", () => {
    render(
      <TopBar
        onToggleSidebar={onToggleSidebarMock}
        sidebarCollapsed={false}
        onToggleRight={onToggleRightMock}
        rightCollapsed={false}
      />
    );

    const sidebarBtn = screen.getByRole("button", { name: "Hide sidebar" });
    fireEvent.click(sidebarBtn);
    expect(onToggleSidebarMock).toHaveBeenCalledTimes(1);

    const rightBtn = screen.getByRole("button", { name: "Hide right panel" });
    fireEvent.click(rightBtn);
    expect(onToggleRightMock).toHaveBeenCalledTimes(1);
  });

  it("handles sidebarCollapsed=true and rightCollapsed=true labels properly", () => {
    render(
      <TopBar
        onToggleSidebar={onToggleSidebarMock}
        sidebarCollapsed={true}
        onToggleRight={onToggleRightMock}
        rightCollapsed={true}
      />
    );

    expect(screen.getByRole("button", { name: "Show sidebar" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Show right panel" })).toBeDefined();
  });

  it("opens settings and command palette via store setters", () => {
    const setSettingsOpenMock = vi.fn();
    const setCommandOpenMock = vi.fn();

    useAppStore.setState({
      setSettingsOpen: setSettingsOpenMock,
      setCommandOpen: setCommandOpenMock,
    });

    render(
      <TopBar
        onToggleSidebar={onToggleSidebarMock}
        sidebarCollapsed={false}
        onToggleRight={onToggleRightMock}
        rightCollapsed={false}
      />
    );

    const cmdBtn = screen.getByRole("button", { name: "Open command palette" });
    fireEvent.click(cmdBtn);
    expect(setCommandOpenMock).toHaveBeenCalledWith(true);

    const settingsBtn = screen.getByRole("button", { name: "Open settings" });
    fireEvent.click(settingsBtn);
    expect(setSettingsOpenMock).toHaveBeenCalledWith(true);
  });

  it("renders unified command pill without redundant Local Developer menu or Sign Out", async () => {
    render(
      <TopBar
        onToggleSidebar={onToggleSidebarMock}
        sidebarCollapsed={false}
        onToggleRight={onToggleRightMock}
        rightCollapsed={false}
      />
    );

    expect(screen.queryByText("LD")).toBeNull();
    expect(screen.queryByText("Local Developer")).toBeNull();
    expect(screen.getByRole("button", { name: "Open command palette" })).toBeDefined();
  });

  it("statically verifies that Sign Out, LogOut icon, and next-auth are not in top-bar.tsx", () => {
    expect(topBarSource).not.toContain("LogOut");
    expect(topBarSource).not.toContain("Sign out");
    expect(topBarSource).not.toContain("signOut");
    expect(topBarSource).not.toContain("next-auth");
  });

  it("gates desktop/platform chrome on mounted to prevent SSR hydration mismatches", () => {
    expect(topBarSource).toContain("const tauriDesktop = mounted && isTauri();");
    expect(topBarSource).toContain("const isMac = mounted && isMacPlatform();");
    expect(topBarSource).toContain("const needsTrafficLightsPad = tauriDesktop && isMac;");
    expect(topBarSource).toContain("{tauriDesktop && !isMac && (");
  });

  it("enables deep Tauri drag-region so empty header space drags the window", () => {
    const { container } = render(
      <TopBar
        onToggleSidebar={onToggleSidebarMock}
        sidebarCollapsed={false}
        onToggleRight={onToggleRightMock}
        rightCollapsed={false}
      />
    );

    const header = container.querySelector("header");
    expect(header?.getAttribute("data-tauri-drag-region")).toBe("deep");
    expect(container.querySelectorAll('[data-tauri-drag-region="false"]').length).toBeGreaterThan(0);
  });
});
