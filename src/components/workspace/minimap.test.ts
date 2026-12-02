// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, fireEvent, cleanup } from "@testing-library/react";
import { buildMinimapBars, Minimap } from "./minimap";

vi.mock("@/hooks/use-translation", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

afterEach(cleanup);

describe("buildMinimapBars", () => {
  it("preserves exact doc lines with lineOffset on small files", () => {
    const bars = buildMinimapBars(["short", "x".repeat(80)], 50, 100);
    expect(bars).toHaveLength(2);
    expect(bars[0].startDocLine).toBe(101);
    expect(bars[1]).toEqual({ pct: 100, startDocLine: 102, endDocLine: 102 });
  });

  it("downsamples large files proportionally across the entire file instead of capping at top lines", () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`);
    const bars = buildMinimapBars(lines, 100, 0);
    expect(bars).toHaveLength(100);
    expect(bars[0].startDocLine).toBe(1);
    expect(bars[bars.length - 1].endDocLine).toBe(2000);
  });

  it("fires onScrollTo once per pointerDown+click sequence", () => {
    const onScrollTo = vi.fn();
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i}`);
    const { getByRole } = render(
      React.createElement(Minimap, {
        content: lines.join("\n"),
        lines,
        onScrollTo,
      }),
    );
    const slider = getByRole("slider");
    Object.defineProperty(slider.firstElementChild!, "getBoundingClientRect", {
      value: () => ({ top: 0, height: 100, left: 0, right: 60, bottom: 100, width: 60 }),
    });
    fireEvent.pointerDown(slider, { button: 0, clientY: 50 });
    fireEvent.click(slider, { clientY: 50 });
    expect(onScrollTo).toHaveBeenCalledTimes(1);
  });

  it("computes bars on a 50,000-line file within budget without regex allocation", () => {
    const lines = Array.from({ length: 50_000 }, (_, i) => `    const line${i} = "value_${i}";`);
    const t0 = performance.now();
    const bars = buildMinimapBars(lines, 200, 0);
    const elapsedMs = performance.now() - t0;
    expect(bars).toHaveLength(200);
    expect(bars[0].startDocLine).toBe(1);
    expect(bars[bars.length - 1].endDocLine).toBe(50_000);
    expect(elapsedMs).toBeLessThan(200);
  });
});
