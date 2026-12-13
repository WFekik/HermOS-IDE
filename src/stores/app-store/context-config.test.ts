// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/api-client", () => ({
  apiGet: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

import { CONTEXT_CONFIG_KEY, loadContextConfig } from "./internals";
import { DEFAULT_CONTEXT_CONFIG } from "@/lib/ai/context-budget";

describe("loadContextConfig", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("returns defaults when nothing is stored", () => {
    expect(loadContextConfig()).toEqual(DEFAULT_CONTEXT_CONFIG);
  });

  it("loads valid percentage values", () => {
    window.localStorage.setItem(
      CONTEXT_CONFIG_KEY,
      JSON.stringify({
        pruneProtectPercent: 35,
        compactionBufferPercent: 5,
        outputTokenCapPercent: 25,
        tailTurns: 4,
      }),
    );
    expect(loadContextConfig()).toEqual({
      pruneProtectPercent: 35,
      compactionBufferPercent: 5,
      outputTokenCapPercent: 25,
      tailTurns: 4,
    });
  });

  it("ignores legacy absolute-token blobs and falls back to defaults", () => {
    window.localStorage.setItem(
      CONTEXT_CONFIG_KEY,
      JSON.stringify({
        pruneProtectTokens: 40_000,
        compactionBuffer: 20_000,
        outputTokenCap: 32_000,
        tailTurns: 3,
      }),
    );
    // tailTurns survived the migration unchanged; token keys have no
    // percentage equivalent and must not leak into the new config.
    expect(loadContextConfig()).toEqual({
      ...DEFAULT_CONTEXT_CONFIG,
      tailTurns: 3,
    });
  });

  it("falls back per-key for out-of-range or wrong-typed values", () => {
    window.localStorage.setItem(
      CONTEXT_CONFIG_KEY,
      JSON.stringify({
        pruneProtectPercent: 999,
        compactionBufferPercent: "10",
        outputTokenCapPercent: 20,
        tailTurns: 0,
      }),
    );
    expect(loadContextConfig()).toEqual({
      pruneProtectPercent: DEFAULT_CONTEXT_CONFIG.pruneProtectPercent,
      compactionBufferPercent: DEFAULT_CONTEXT_CONFIG.compactionBufferPercent,
      outputTokenCapPercent: 20,
      tailTurns: DEFAULT_CONTEXT_CONFIG.tailTurns,
    });
  });

  it("returns defaults for corrupt JSON", () => {
    window.localStorage.setItem(CONTEXT_CONFIG_KEY, "{not json");
    expect(loadContextConfig()).toEqual(DEFAULT_CONTEXT_CONFIG);
  });
});
