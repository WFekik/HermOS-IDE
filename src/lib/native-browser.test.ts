// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import {
  computeFittedNativeRect,
  computeFittedViewportDimensions,
  computeNativeBounds,
  computeNativeClipBounds,
  isMainWindowTarget,
  nativeWebviewLabel,
  pickNativeBindCandidates,
  snapViewportForDpr,
  urlsEquivalent,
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

describe("computeNativeClipBounds", () => {
  it("maps an overlay rect to its exact physical hole without padding", () => {
    expect(
      computeNativeClipBounds({ left: 100, top: 80, width: 320, height: 200 }, 1),
    ).toEqual({ x: 100, y: 80, w: 320, h: 200 });
    expect(
      computeNativeClipBounds({ left: 100.6, top: 80.2, width: 320.4, height: 200.5 }, 1.25),
    ).toEqual({ x: 126, y: 100, w: 400, h: 251 });
  });

  it("rounds each edge to the nearest pixel so no panel-background frame shows", () => {
    const hole = computeNativeClipBounds(
      { left: 10.2, top: 20.9, width: 99.7, height: 50.2 },
      1,
    );
    expect(hole).toEqual({ x: 10, y: 21, w: 100, h: 50 });
    expect(Math.abs(hole.x - 10.2)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(hole.y - 20.9)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(hole.x + hole.w - (10.2 + 99.7))).toBeLessThanOrEqual(0.5);
    expect(Math.abs(hole.y + hole.h - (20.9 + 50.2))).toBeLessThanOrEqual(0.5);
  });

  it("falls back to scale 1 for invalid input", () => {
    expect(
      computeNativeClipBounds({ left: 5, top: 6, width: 7, height: 8 }, Number.NaN),
    ).toEqual({ x: 5, y: 6, w: 7, h: 8 });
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

  it("prioritizes URL-matching fresh target when multiple panes mount in parallel", () => {
    const pageC = target("CCCC3333", "https://c.example/");
    const picked = pickNativeBindCandidates([shell, pageA], [shell, pageA, pageB, pageC], {
      preferredUrl: "https://c.example/",
    });
    expect(picked[0]?.id).toBe("CCCC3333");
    expect(picked.map((t) => t.id)).toEqual(["CCCC3333", "BBBB2222"]);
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

describe("legacy fitted sizing", () => {
  it("snaps CSS viewport sizes for fractional DPRs so physical pixels are exact integers", () => {
    expect(snapViewportForDpr(901.7, 603.4, 1.25)).toEqual({
      width: 900,
      height: 600,
      deviceScaleFactor: 1.25,
    });
    expect(snapViewportForDpr(901, 601, 1.5)).toEqual({
      width: 900,
      height: 600,
      deviceScaleFactor: 1.5,
    });
  });

  it("preserves exact 1:1 dimensions when the outer container is large enough", () => {
    expect(
      computeFittedViewportDimensions(
        { deviceWidth: 1280, deviceHeight: 800 },
        { width: 1600, height: 1000 },
        1,
      ),
    ).toEqual({ width: 1280, height: 800 });
    expect(
      computeFittedViewportDimensions(
        { deviceWidth: 1280, deviceHeight: 800 },
        null,
        1,
      ),
    ).toEqual({ width: 1280, height: 800 });
  });

  it("scales proportionally without distorting aspect ratio when the container is smaller", () => {
    expect(
      computeFittedViewportDimensions(
        { deviceWidth: 1280, deviceHeight: 800 },
        { width: 640, height: 600 },
        1,
      ),
    ).toEqual({ width: 640, height: 400 });
  });

  it("centers the snapped fitted box inside the outer rect", () => {
    expect(
      computeFittedNativeRect({ left: 100, top: 50, width: 1000, height: 700 }, 1),
    ).toEqual({ left: 100, top: 50, width: 1000, height: 700 });
    const fitted = computeFittedNativeRect(
      { left: 100, top: 50, width: 901, height: 603 },
      1.25,
    );
    expect(fitted.width).toBe(900);
    expect(fitted.height).toBe(600);
    expect(fitted.left).toBeCloseTo(100.5);
    expect(fitted.top).toBeCloseTo(51.5);
  });
});

describe("urlsEquivalent", () => {
  it("treats redirect-normalized variants as equal", () => {
    expect(urlsEquivalent("https://google.com", "https://www.google.com/")).toBe(true);
    expect(urlsEquivalent("https://example.com/page", "https://www.example.com/page")).toBe(true);
    expect(urlsEquivalent("https://example.com/a?x=1", "https://example.com/a?x=2")).toBe(false);
    expect(urlsEquivalent("https://example.com/a", "https://example.com/b")).toBe(false);
    expect(urlsEquivalent("about:blank", "about:blank")).toBe(true);
    expect(urlsEquivalent("adapter://x", "https://example.com/")).toBe(false);
  });

  it("bind candidates fall back to redirect-normalized URL match", () => {
    const shell = target("shell", "http://127.0.0.1:3000/?v=1.2.0");
    const page = target("BBBB2222", "https://www.google.com/");
    const picked = pickNativeBindCandidates([shell, page], [shell, page], {
      preferredUrl: "https://google.com",
    });
    expect(picked.map((t) => t.id)).toEqual(["BBBB2222"]);
  });
});

describe("clip rects for overlay holes", () => {
  it("converts a CSS overlay rect to physical clip coordinates", () => {
    const overlay = { left: 200, top: 100, width: 400, height: 200 };
    const b = computeNativeBounds(overlay, 1.375, true);
    expect({ x: b.x, y: b.y, w: b.w, h: b.h }).toEqual({ x: 275, y: 138, w: 550, h: 275 });
  });
});
