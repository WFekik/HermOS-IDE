import { describe, it, expect, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { EventEmitter } from "events";
import { SKIP_DIRS, isSkipped, subscribeToFileWatch, stopFileWatch, addGlobalWatchHook } from "./file-watcher";

describe("file-watcher SKIP_DIRS & isSkipped", () => {
  it("includes heavy build, cache, test, and dependency directories", () => {
    const requiredHeavyDirs = [
      ".next-build",
      ".next",
      ".coverage",
      "coverage",
      ".nyc_output",
      "node_modules",
      "dist",
      "build",
      "out",
      ".output",
      ".turbo",
      ".cache",
      "target",
      "__pycache__",
      ".pytest_cache",
      ".venv",
    ];
    for (const dir of requiredHeavyDirs) {
      expect(SKIP_DIRS.has(dir)).toBe(true);
    }
  });

  it("strictly does not include .github or .gemini in skipped directories", () => {
    expect(SKIP_DIRS.has(".github")).toBe(false);
    expect(SKIP_DIRS.has(".gemini")).toBe(false);
  });

  it("isSkipped correctly skips paths inside heavy directories but allows normal and .github files", () => {
    expect(isSkipped(".next-build/manifest.json")).toBe(true);
    expect(isSkipped(".coverage/lcov.info")).toBe(true);
    expect(isSkipped("coverage/coverage-final.json")).toBe(true);
    expect(isSkipped("node_modules/foo/package.json")).toBe(true);
    expect(isSkipped("target/debug/app.exe")).toBe(true);

    expect(isSkipped("src/index.ts")).toBe(false);
    expect(isSkipped(".github/workflows/ci.yml")).toBe(false);
    expect(isSkipped(".gemini/prompt.md")).toBe(false);
  });

  it("does not emit workspace delete event on ENOSPC watcher error when workspace root still exists", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hermos-fw-err-"));
    const fakeWatcher = new EventEmitter() as unknown as fs.FSWatcher & EventEmitter;
    fakeWatcher.close = vi.fn();
    const watchSpy = vi.spyOn(fs, "watch").mockReturnValue(fakeWatcher);

    const events: Array<{ path: string; event: string }> = [];
    const unsub = subscribeToFileWatch("u-fw-test", tmpRoot, (ev) => events.push(ev));

    const enospc = Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    fakeWatcher.emit("error", enospc);

    expect(events.filter((e) => e.path === "." && e.event === "delete")).toHaveLength(0);

    unsub();
    stopFileWatch("u-fw-test");
    watchSpy.mockRestore();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("invokes global watch hooks cleanly when file changes flush", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hermos-fw-hook-"));
    const fakeWatcher = new EventEmitter() as unknown as fs.FSWatcher & EventEmitter;
    fakeWatcher.close = vi.fn();
    const watchSpy = vi.spyOn(fs, "watch").mockReturnValue(fakeWatcher);

    const hookCalls: Array<{ root: string; path: string }> = [];
    const removeHook = addGlobalWatchHook((root, ev) => {
      hookCalls.push({ root, path: ev.path });
    });

    const unsub = subscribeToFileWatch("u-fw-hook", tmpRoot, () => {});
    fakeWatcher.emit("change", "change", "src/index.ts");

    await new Promise((r) => setTimeout(r, 220));
    expect(hookCalls.some((c) => c.root === tmpRoot && c.path === "src/index.ts")).toBe(true);

    removeHook();
    unsub();
    stopFileWatch("u-fw-hook");
    watchSpy.mockRestore();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
});
