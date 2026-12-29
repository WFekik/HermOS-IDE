import { describe, it, expect } from "vitest";
import { extractToolVisionAttachments } from "./vision-attachments";

describe("extractToolVisionAttachments", () => {
  it("extracts computer_observe frame.imageDataUrl and preserves metadata without base64 bloat", () => {
    const fakePng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const raw = {
      capabilities: { supported: true, os: "windows" },
      session: { phase: "observing", mode: "ask" },
      windows: [{ id: 1, title: "Notepad", bounds: { x: 0, y: 0, width: 800, height: 600 }, focused: true }],
      frame: {
        imageDataUrl: `data:image/png;base64,${fakePng}`,
        width: 960,
        height: 540,
        displayBounds: { x: 0, y: 0, width: 1920, height: 1080 },
        activeWindow: "Notepad",
        capturedAtMs: 1700000000000,
        elapsedMs: 42,
      },
    };

    const extracted = extractToolVisionAttachments("computer_observe", raw);
    expect(extracted).not.toBeNull();
    expect(extracted!.images).toEqual([
      { mediaType: "image/png", base64: fakePng, label: "Desktop screenshot" },
    ]);

    const sanitized = extracted!.sanitizedResult as Record<string, unknown>;
    expect(sanitized.windows).toEqual(raw.windows);
    const frame = sanitized.frame as Record<string, unknown>;
    expect(frame.imageDataUrl).toBeUndefined();
    expect(frame.imageAttached).toBe(true);
    expect(frame.width).toBe(960);
    expect(frame.height).toBe(540);
    expect(JSON.stringify(sanitized).length).toBeLessThan(1000);
  });

  it("still strips oversized computer_observe imageDataUrl even when over byte cap", () => {
    const hugeBase64 = "A".repeat(400);
    const extracted = extractToolVisionAttachments(
      "computer_observe",
      {
        windows: [],
        frame: {
          imageDataUrl: `data:image/png;base64,${hugeBase64}`,
          width: 1920,
          height: 1080,
        },
      },
      10,
    );
    expect(extracted).not.toBeNull();
    expect(extracted!.images).toHaveLength(0);
    const frame = (extracted!.sanitizedResult as { frame: Record<string, unknown> }).frame;
    expect(frame.imageDataUrl).toBeUndefined();
    expect(frame.imageAttached).toBe(false);
  });

  it("returns null for computer_observe without a screenshot frame", () => {
    expect(
      extractToolVisionAttachments("computer_observe", {
        capabilities: { supported: true },
        windows: [],
      }),
    ).toBeNull();
  });
});
