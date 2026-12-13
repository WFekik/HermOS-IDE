// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import {
  computeNativeBounds,
  isMainWindowTarget,
  nativeWebviewLabel,
  pickNativeBindCandidates,
  type NativeCdpTarget,
} from "./native-browser";

// Mirrors the Rust-side label policy (browser_webview.rs).
const isValidNativeLabel = (label: string) =>
  label.length > "hermos-browser-".length &&
  label.length <= 96 &&
  /^hermos-browser-[A-Za-z0-9_-]+$/.test(label);

const target = (id: string, url: string): NativeCdpTarget => ({ id, type: "page", url });

describe("nativeWebviewLabel", () => {
  it("is deterministic and matches the Rust label policy", () => {
    const label = nativeWebviewLabel("user_1:conv_abc-123");
    expect(label).toBe(nativeWebviewLabel("user_1:conv_abc-123"));
    expect(isValidNativeLabel(label)).toBe(true);
    expect(label.startsWith("hermos-browser-")).toBe(true);
  });

  it("defaults empty keys and sanitizes punctuation", () => {
    expect(isValidNativeLabel(nativeWebviewLabel(null))).toBe(true);
    expect(isValidNativeLabel(nativeWebviewLabel("  "))).toBe(true);
    expect(isValidNativeLabel(nativeWebviewLabel("a/b\\c:d.e"))).toBe(true);
  });

  it("keeps keys differing only by punctuation distinct", () => {
    expect(nativeWebviewLabel("user:conv-1")).not.toBe(nativeWebviewLabel("user_conv-1"));
    expect(nativeWebviewLabel("user:conv-1")).not.toBe(nativeWebviewLabel("user:conv-2"));
  });

  it("caps very long session keys within the label limit", () => {
    const label = nativeWebviewLabel(`user_${"x".repeat(200)}`);
    expect(label.length).toBeLessThanOrEqual(96);
    expect(isValidNativeLabel(label)).toBe(true);
  });
});

describe("computeNativeBounds", () => {
  const rect = { left: 100, top: 50, width: 800, height: 600 };

  it("scales CSS pixels to physical pixels", () => {
    expect(computeNativeBounds(rect, 1.5, true)).toEqual({
      x: 150,
      y: 75,
      w: 1200,
      h: 900,
      visible: true,
    });
    expect(computeNativeBounds(rect, 1, true)).toEqual({
      x: 100,
      y: 50,
      w: 800,
      h: 600,
      visible: true,
    });
  });

  it("hides for collapsed, tiny, or invalid-scale rects", () => {
    expect(computeNativeBounds(rect, 1, false).visible).toBe(false);
    expect(computeNativeBounds({ ...rect, width: 1 }, 1, true)).toEqual({
      x: 100,
      y: 50,
      w: 0,
      h: 0,
      visible: false,
    });
    expect(computeNativeBounds(rect, Number.NaN, true).w).toBe(800);
  });
});

describe("isMainWindowTarget", () => {
  it("matches the version-tagged IDE shell page only", () => {
    expect(isMainWindowTarget(target("a", "http://127.0.0.1:3000/?v=1.2.0"))).toBe(true);
    expect(isMainWindowTarget(target("b", "http://localhost:3000/?v=1.2.0"))).toBe(true);
    expect(isMainWindowTarget(target("c", "https://example.com/?v=1"))).toBe(false);
    expect(isMainWindowTarget(target("d", "http://127.0.0.1:3000/page"))).toBe(false);
    expect(isMainWindowTarget(target("e", "about:blank"))).toBe(false);
  });
});

describe("pickNativeBindCandidates", () => {
  const shell = target("shell", "http://127.0.0.1:3000/?v=1.2.0");
  const pageA = target("AAAA1111", "https://a.example/");
  const pageB = target("BBBB2222", "https://b.example/");

  it("prefers the server-bound target on remount", () => {
    const picked = pickNativeBindCandidates([shell, pageA, pageB], [shell, pageA, pageB], {
      preferredTargetId: "BBBB2222",
    });
    expect(picked[0]?.id).toBe("BBBB2222");
  });

  it("prefers freshly appeared targets over pre-existing ones", () => {
    const picked = pickNativeBindCandidates([shell, pageA], [shell, pageA, pageB]);
    expect(picked[0]?.id).toBe("BBBB2222");
  });

  it("falls back to URL match only (never an arbitrary page)", () => {
    const byUrl = pickNativeBindCandidates([shell, pageA, pageB], [shell, pageA, pageB], {
      preferredUrl: "https://b.example/",
    });
    expect(byUrl[0]?.id).toBe("BBBB2222");

    const any = pickNativeBindCandidates([shell], [shell]);
    expect(any).toEqual([]);
  });
});
