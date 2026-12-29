// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, afterEach, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ComputerUseButton } from "./computer-use-button";

vi.mock("@/lib/tauri", () => ({
  isTauri: vi.fn(() => false),
}));
vi.mock("@/lib/computer-use", () => ({
  getComputerCapabilities: vi.fn(),
  getComputerSession: vi.fn(),
  startComputerSession: vi.fn(),
  pauseComputerSession: vi.fn(),
  stopComputerSession: vi.fn(),
  openComputerFloatingBar: vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { isTauri } from "@/lib/tauri";
import {
  getComputerCapabilities,
  getComputerSession,
  startComputerSession,
  openComputerFloatingBar,
} from "@/lib/computer-use";

describe("ComputerUseButton", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
  });

  afterEach(cleanup);

  it("renders lean controls without heavy preview/windows clutter and launches the floating mini bar", async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(getComputerCapabilities).mockResolvedValue({
      supported: true,
      os: "windows",
      backend: "Win32",
      screenCaptureSupported: true,
      inputInjectionSupported: true,
      windowListSupported: true,
      a11ySupported: false,
      virtualCursorSupported: false,
      overrideShortcut: "Esc Esc",
      permissions: { screen: true, accessibility: false, input: true },
    });
    vi.mocked(getComputerSession).mockResolvedValue({
      sessionId: null,
      phase: "idle",
      mode: "ask",
      frameCount: 0,
      actionCount: 0,
    });
    vi.mocked(startComputerSession).mockResolvedValue({
      sessionId: "cu-1",
      phase: "observing",
      mode: "ask",
      frameCount: 0,
      actionCount: 0,
    });
    vi.mocked(openComputerFloatingBar).mockResolvedValue();

    render(
      <TooltipProvider>
        <ComputerUseButton />
      </TooltipProvider>,
    );

    const trigger = screen.getByTestId("top-bar-computer-use-btn");
    expect(trigger.textContent).toContain("Computer Use");
    fireEvent.click(trigger);
    expect(await screen.findByText("Ready")).toBeTruthy();

    // Heavy screenshot/stream/windows widgets were removed for performance
    expect(screen.queryByRole("button", { name: /Snap/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Stream/i })).toBeNull();
    expect(screen.queryByText(/Active Windows/i)).toBeNull();

    // Clicking Minimize & Float Bar starts session and opens the floating pill
    fireEvent.click(screen.getByRole("button", { name: /Minimize & Float Bar/i }));
    await waitFor(() => {
      expect(startComputerSession).toHaveBeenCalledWith("ask");
      expect(openComputerFloatingBar).toHaveBeenCalledTimes(1);
    });
  });

  it("shows honest unavailable reason when host backend is disabled", async () => {
    vi.mocked(isTauri).mockReturnValue(false);
    vi.mocked(getComputerCapabilities).mockResolvedValue({
      supported: false,
      os: "linux",
      backend: "Native Windows host required",
      screenCaptureSupported: false,
      inputInjectionSupported: false,
      windowListSupported: false,
      a11ySupported: false,
      virtualCursorSupported: false,
      overrideShortcut: "Esc Esc",
      permissions: { screen: false, accessibility: false, input: false },
    });
    vi.mocked(getComputerSession).mockResolvedValue({
      sessionId: null,
      phase: "idle",
      mode: "observe",
      frameCount: 0,
      actionCount: 0,
    });

    render(
      <TooltipProvider>
        <ComputerUseButton />
      </TooltipProvider>,
    );

    const trigger = screen.getByTestId("top-bar-computer-use-btn");
    expect(trigger.textContent).toContain("Computer Use");
    fireEvent.click(trigger);
    expect(await screen.findByText("Unavailable")).toBeTruthy();
    expect(screen.getByText("Native Windows host required")).toBeTruthy();
  });
});
