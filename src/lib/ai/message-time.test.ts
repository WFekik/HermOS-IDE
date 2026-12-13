import { describe, it, expect } from "vitest";
import { formatCurrentTime, formatMessageTime, withTimeMarker } from "./message-time";

describe("formatMessageTime", () => {
  it("formats local time as fixed-width YYYY-MM-DD HH:mm", () => {
    expect(formatMessageTime(new Date(2026, 0, 5, 9, 7))).toBe("2026-01-05 09:07");
    expect(formatMessageTime(new Date(2026, 11, 13, 23, 59))).toBe("2026-12-13 23:59");
  });

  it("returns null for missing or invalid dates", () => {
    expect(formatMessageTime()).toBeNull();
    expect(formatMessageTime(null)).toBeNull();
    expect(formatMessageTime(new Date(Number.NaN))).toBeNull();
    // Strings are not Dates — callers must pass real Date objects.
    expect(formatMessageTime("2026-01-05" as unknown as Date)).toBeNull();
  });
});

describe("withTimeMarker", () => {
  const stamp = new Date(2026, 0, 5, 9, 7);

  it("prefixes content with its local timestamp", () => {
    expect(withTimeMarker("run the tests", stamp)).toBe("[2026-01-05 09:07] run the tests");
  });

  it("is idempotent so re-serialization never stacks markers", () => {
    const once = withTimeMarker("run the tests", stamp);
    expect(withTimeMarker(once, stamp)).toBe(once);
    expect(withTimeMarker(once, new Date(2026, 5, 5, 10, 10))).toBe(once);
  });

  it("leaves compaction summaries untouched", () => {
    const summary = '<context_summary compacted="true">\n## Objective\n- x\n</context_summary>';
    expect(withTimeMarker(summary, stamp)).toBe(summary);
  });

  it("returns content unchanged without a valid date", () => {
    expect(withTimeMarker("hello")).toBe("hello");
    expect(withTimeMarker("hello", null)).toBe("hello");
    expect(withTimeMarker("", stamp)).toBe("");
  });
});

describe("formatCurrentTime", () => {
  it("includes the year and an IANA zone when available", () => {
    const text = formatCurrentTime(new Date(2026, 11, 13, 14, 32));
    expect(text).toContain("2026");
    expect(text).toContain("13");
    expect(text).toMatch(/\(.+\)$/);
  });
});
