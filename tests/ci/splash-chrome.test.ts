import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

/**
 * Static assertions for the frameless window chrome shared by the static
 * splash (public/splash.html + tauri-window-controls.js) and the React
 * titlebar (src/components/ide/window-controls.tsx).
 */
const rootDir = path.resolve(__dirname, "..", "..");
const splashHtml = fs.readFileSync(path.join(rootDir, "public", "splash.html"), "utf-8");
const chromeJs = fs.readFileSync(
  path.join(rootDir, "public", "tauri-window-controls.js"),
  "utf-8",
);
const windowControls = fs.readFileSync(
  path.join(rootDir, "src", "components", "ide", "window-controls.tsx"),
  "utf-8",
);

describe("splash window chrome", () => {
  it("splash has three labeled buttons with no-drag zones", () => {
    for (const label of ['aria-label="Minimize"', 'aria-label="Maximize"', 'aria-label="Close"']) {
      expect(splashHtml).toContain(label);
    }
    expect(splashHtml).toContain('data-tauri-drag-region="false"');
    expect(splashHtml).toContain("-webkit-app-region: no-drag");
  });

  it("splash status text is a live region", () => {
    expect(splashHtml).toContain('role="status"');
    expect(splashHtml).toContain('aria-live="polite"');
  });

  it("splash respects reduced motion", () => {
    expect(splashHtml).toContain("prefers-reduced-motion");
  });

  it("controls script wires the same IPC shapes as the React controls", () => {
    for (const method of ["minimize", "maximize", "unmaximize", "close", "isMaximized"]) {
      expect(chromeJs).toContain(method);
      expect(windowControls).toContain(method === "isMaximized" ? "isMaximized" : method);
    }
  });

  it("React controls carry no-drag marking and 44px targets", () => {
    expect(windowControls).toContain('data-tauri-drag-region="false"');
    expect(windowControls).toContain("min-w-11");
    expect(windowControls).toContain("min-h-11");
  });

  it("splash window script redirects cleanly if backend is already running on load or pageshow", async () => {
    expect(chromeJs).toContain("get_backend_url");
    expect(chromeJs).toContain("pageshow");
    expect(chromeJs).toContain("location.replace");

    const vm = await import("node:vm");
    const replaceSpy = vi.fn();
    const invokeSpy = vi.fn(async (cmd: string) =>
      cmd === "get_backend_url" ? "http://127.0.0.1:3001/?v=1.1.5" : false,
    );
    const listeners: Record<string, Array<() => void>> = {};
    const ctx = vm.createContext({
      window: {
        __TAURI_INTERNALS__: { invoke: invokeSpy },
        location: { replace: replaceSpy },
        addEventListener: (evt: string, cb: () => void) => {
          (listeners[evt] ??= []).push(cb);
        },
      },
      document: {
        readyState: "complete",
        getElementById: () => null,
        addEventListener: () => {},
      },
      navigator: { platform: "Win32", userAgent: "Windows" },
      setTimeout,
      clearTimeout,
    });
    vm.runInContext(chromeJs, ctx);
    await new Promise((r) => setTimeout(r, 0));
    expect(replaceSpy).toHaveBeenCalledWith("http://127.0.0.1:3001/?v=1.1.5");

    replaceSpy.mockClear();
    for (const cb of listeners.pageshow ?? []) cb();
    await new Promise((r) => setTimeout(r, 0));
    expect(replaceSpy).not.toHaveBeenCalled();

    // A separate splash instance honors the Rust-set redirect guard too.
    const guardedReplaceSpy = vi.fn();
    const guardedCtx = vm.createContext({
      window: {
        __hermosRedirecting: true,
        __TAURI_INTERNALS__: { invoke: invokeSpy },
        location: { replace: guardedReplaceSpy },
        addEventListener: () => {},
      },
      document: {
        readyState: "complete",
        getElementById: () => null,
        addEventListener: () => {},
      },
      navigator: { platform: "MacIntel", userAgent: "Macintosh" },
      setTimeout,
      clearTimeout,
    });
    vm.runInContext(chromeJs, guardedCtx);
    await new Promise((r) => setTimeout(r, 0));
    expect(guardedReplaceSpy).not.toHaveBeenCalled();
  });

  it("avoids animated drop-shadow in splash keyframes and shows slow-boot hints only after delay", async () => {
    const strokePulseBlock = splashHtml.match(/@keyframes\s+stroke-pulse\s*\{[\s\S]*?\n  \}/);
    expect(strokePulseBlock?.[0]).toBeTruthy();
    expect(strokePulseBlock?.[0]).not.toContain("drop-shadow");
    expect(splashHtml).toContain('id="boot-hint"');

    vi.useFakeTimers();
    try {
      const vm = await import("node:vm");
      const statusEl = { textContent: "" };
      const classes = new Set<string>();
      const hintEl = {
        textContent: "",
        classList: { add: (c: string) => classes.add(c) },
      };
      const listeners: Record<string, Array<() => void>> = {};
      const ctx = vm.createContext({
        window: {
          addEventListener: (evt: string, cb: () => void) => {
            (listeners[evt] ??= []).push(cb);
          },
        },
        document: {
          readyState: "complete",
          getElementById: (id: string) =>
            id === "boot-hint" ? hintEl : id === "st" ? statusEl : null,
          addEventListener: () => {},
        },
        navigator: { platform: "MacIntel", userAgent: "Macintosh" },
        setTimeout,
        clearTimeout,
      });
      vm.runInContext(chromeJs, ctx);

      expect(classes.has("visible")).toBe(false);
      vi.advanceTimersByTime(4000);
      expect(classes.has("visible")).toBe(true);
      expect(hintEl.textContent).toBe("Starting local workspace...");
      expect(statusEl.textContent).toBe("Starting local workspace...");

      for (const cb of listeners.pagehide ?? []) cb();
      vi.advanceTimersByTime(10000);
      expect(hintEl.textContent).toBe("Starting local workspace...");
    } finally {
      vi.useRealTimers();
    }
  });
});
