// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, cleanup } from "@testing-library/react";
import fs from "node:fs";
import path from "node:path";
import { AppearanceApplier } from "@/components/appearance-applier";

vi.mock("@/components/theme/theme-provider", () => ({
  useTheme: () => ({ resolvedTheme: "dark" }),
}));

vi.mock("@/lib/color-theme", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/color-theme")>();
  return {
    ...actual,
    applyThemeToDocument: vi.fn(),
  };
});

const origPlatform = navigator.platform;
const origUserAgent = navigator.userAgent;

function mockPlatform(platform: string, userAgent: string) {
  Object.defineProperty(navigator, "platform", { value: platform, configurable: true });
  Object.defineProperty(navigator, "userAgent", { value: userAgent, configurable: true });
}

describe("AppearanceApplier macOS desktop compositor guard", () => {
  beforeEach(() => {
    document.documentElement.removeAttribute("data-macos-desktop");
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  afterEach(() => {
    cleanup();
    document.documentElement.removeAttribute("data-macos-desktop");
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    mockPlatform(origPlatform, origUserAgent);
  });

  it("sets data-macos-desktop on macOS Tauri desktop and removes it on unmount", () => {
    mockPlatform("MacIntel", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    const { unmount } = render(<AppearanceApplier />);
    expect(document.documentElement.getAttribute("data-macos-desktop")).toBe("true");

    unmount();
    expect(document.documentElement.getAttribute("data-macos-desktop")).toBeNull();
  });

  it("does not set data-macos-desktop in browser mode or on Windows desktop", () => {
    mockPlatform("MacIntel", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
    const browserRender = render(<AppearanceApplier />);
    expect(document.documentElement.getAttribute("data-macos-desktop")).toBeNull();
    browserRender.unmount();

    mockPlatform("Win32", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    render(<AppearanceApplier />);
    expect(document.documentElement.getAttribute("data-macos-desktop")).toBeNull();
  });

  it("disables backdrop-filter and keeps top/composer bars opaque on macOS desktop", () => {
    const rootDir = path.resolve(__dirname, "..", "..");
    const globalsCss = fs.readFileSync(path.join(rootDir, "src", "app", "globals.css"), "utf-8");
    const composerSrc = fs.readFileSync(
      path.join(rootDir, "src", "components", "ide", "composer.tsx"),
      "utf-8",
    );

    expect(globalsCss).toContain('html[data-macos-desktop="true"] [class*="backdrop-blur"]');
    expect(globalsCss).toContain("backdrop-filter: none !important;");
    expect(globalsCss).toContain("-webkit-backdrop-filter: none !important;");
    expect(globalsCss).toContain('html[data-macos-desktop="true"] header[data-tauri-drag-region]');
    expect(globalsCss).toContain('html[data-macos-desktop="true"] [data-composer-bar]');
    expect(composerSrc).toContain("data-composer-bar");
  });
});
