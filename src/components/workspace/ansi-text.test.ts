import { describe, it, expect } from "vitest";
import { parseAnsiSegments } from "./ansi-text";

describe("parseAnsiSegments", () => {
  it("parses foreground colors, bold, and resets cleanly", () => {
    const segs = parseAnsiSegments("plain \x1b[1;31merror\x1b[0m done");
    expect(segs).toEqual([
      { text: "plain ", fgClass: undefined, bgClass: undefined, bold: false, dim: false, italic: false, underline: false },
      { text: "error", fgClass: "text-red-600 dark:text-red-400", bgClass: undefined, bold: true, dim: false, italic: false, underline: false },
      { text: " done", fgClass: undefined, bgClass: undefined, bold: false, dim: false, italic: false, underline: false },
    ]);
  });

  it("strips non-SGR control and OSC sequences", () => {
    const segs = parseAnsiSegments("\x1b]0;Window Title\x07\x1b[2Kok");
    expect(segs).toHaveLength(1);
    expect(segs[0].text).toBe("ok");
  });

  it("returns empty array for empty input", () => {
    expect(parseAnsiSegments("")).toEqual([]);
  });
});
