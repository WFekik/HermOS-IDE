import { describe, it, expect } from "vitest";
import {
  isPartialWorkspaceFile,
  offsetToLineCol,
  offsetToLineColFromLines,
  spliceLines,
  lineColToOffset,
  getSelectionSlice,
  spliceTextRange,
  applyTabIndent,
  applyAutoClosePair,
  applyPairBackspace,
  applyEnterAutoIndent,
  findMatches,
} from "./editor-utils";

describe("editor-utils", () => {
  describe("isPartialWorkspaceFile", () => {
    it("detects truncated or ranged files but ignores binary/full files", () => {
      expect(isPartialWorkspaceFile(undefined)).toBe(false);
      expect(isPartialWorkspaceFile({ path: "a.bin", content: "", size: 100, isBinary: true, truncated: true })).toBe(false);
      expect(isPartialWorkspaceFile({ path: "a.ts", content: "hi", size: 2, truncated: false })).toBe(false);
      expect(isPartialWorkspaceFile({ path: "a.ts", content: "hi", size: 999999, truncated: true })).toBe(true);
      expect(isPartialWorkspaceFile({ path: "a.ts", content: "hi", size: 100, startLine: 10, endLine: 20, totalLines: 100 })).toBe(true);
      expect(isPartialWorkspaceFile({ path: "a.ts", content: "hi", size: 100, startLine: 1, endLine: 100, totalLines: 100 })).toBe(false);
    });
  });

  describe("offsetToLineCol / lineColToOffset", () => {
    it("round-trips offsets with optional lineOffset", () => {
      const text = "alpha\nbeta gamma\ndelta";
      expect(offsetToLineCol(text, 0)).toEqual({ line: 1, col: 1 });
      expect(offsetToLineCol(text, 6)).toEqual({ line: 2, col: 1 });
      expect(offsetToLineCol(text, 11)).toEqual({ line: 2, col: 6 });
      expect(offsetToLineCol(text, 11, 100)).toEqual({ line: 102, col: 6 });

      expect(lineColToOffset(text, 2, 6)).toBe(11);
      expect(lineColToOffset(text, 102, 6, 100)).toBe(11);
      expect(lineColToOffset(text, 1, 999)).toBe(5);
    });
  });

  describe("offsetToLineColFromLines", () => {
    it("matches offsetToLineCol for every offset", () => {
      const text = "alpha\n\nbeta gamma\ndelta\n";
      const lines = text.split("\n");
      for (let o = 0; o <= text.length; o++) {
        expect(offsetToLineColFromLines(lines, o)).toEqual(offsetToLineCol(text, o));
        expect(offsetToLineColFromLines(lines, o, 100)).toEqual(offsetToLineCol(text, o, 100));
      }
      expect(offsetToLineColFromLines([], 0)).toEqual({ line: 1, col: 1 });
    });
  });

  describe("spliceLines", () => {
    it("reproduces split(next) across edit shapes and returns the same array when unchanged", () => {
      const cases: Array<[string, string]> = [
        ["", "hello"],
        ["hello", ""],
        ["a\nb\nc", "a\nB\nc"],
        ["a\nb\nc", "a\nx\ny\nc"],
        ["one\ntwo\nthree", "one\nthree"],
        ["no newline at all", "no newline at all!"],
        ["trailing\n", "trailing\nline"],
        ["keep\nold1\nold2\nkeep2", "keep\nnew1\nnew2\nnew3\nkeep2"],
      ];
      for (const [prev, next] of cases) {
        expect(spliceLines(prev.split("\n"), prev, next)).toEqual(next.split("\n"));
      }
      const prevLines = "l1\nl2\nl3".split("\n");
      expect(spliceLines(prevLines, "l1\nl2\nl3", "l1\nl2\nl3")).toBe(prevLines);
    });
  });

  describe("getSelectionSlice & spliceTextRange", () => {
    it("captures exact highlighted span and splices without touching outside lines", () => {
      const text = "const a = 1;\nconst b = 2;\nconst c = 3;";
      const start = text.indexOf("const b = 2;");
      const end = start + "const b = 2;".length;
      const slice = getSelectionSlice(text, start, end);
      expect(slice).toEqual({
        selectedCode: "const b = 2;",
        startLine: 2,
        endLine: 2,
        replaceStart: start,
        replaceEnd: end,
      });

      const patched = spliceTextRange(text, slice.replaceStart, slice.replaceEnd, "const b = 42;");
      expect(patched).toBe("const a = 1;\nconst b = 42;\nconst c = 3;");
    });

    it("captures bounded context around caret when nothing is selected", () => {
      const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
      const text = lines.join("\n");
      const line10Start = text.indexOf("line 10");
      const slice = getSelectionSlice(text, line10Start, line10Start, 100);
      expect(slice.startLine).toBe(105);
      expect(slice.endLine).toBe(120);
      expect(slice.selectedCode).toContain("line 10");
    });
  });

  describe("applyTabIndent", () => {
    it("indents and unindents multi-line selections cleanly", () => {
      const text = "one\ntwo\nthree";
      const res = applyTabIndent(text, 0, text.length, false);
      expect(res.value).toBe("  one\n  two\n  three");

      const back = applyTabIndent(res.value, res.selectionStart, res.selectionEnd, true);
      expect(back.value).toBe(text);
    });
  });

  describe("applyAutoClosePair / applyPairBackspace / applyEnterAutoIndent", () => {
    it("auto-closes brackets, skips over closing brackets, and deletes pairs", () => {
      const closed = applyAutoClosePair("const x = ", 10, 10, "(");
      expect(closed).toEqual({ value: "const x = ()", selectionStart: 11, selectionEnd: 11 });

      const skipped = applyAutoClosePair("const x = ()", 11, 11, ")");
      expect(skipped).toEqual({ value: "const x = ()", selectionStart: 12, selectionEnd: 12 });

      const backspaced = applyPairBackspace("const x = ()", 11, 11);
      expect(backspaced).toEqual({ value: "const x = ", selectionStart: 10, selectionEnd: 10 });

      expect(applyAutoClosePair("don", 3, 3, "'")).toBeNull();
    });

    it("expands braces across indented lines on Enter", () => {
      const res = applyEnterAutoIndent("  if (ok) {}", 11, 11);
      expect(res.value).toBe("  if (ok) {\n    \n  }");
      expect(res.selectionStart).toBe(16);
    });
  });

  describe("findMatches", () => {
    it("tracks accurate 1-based line and column positions", () => {
      const text = "foo bar foo\nsecond Foo line";
      const ci = findMatches(text, "foo", { caseSensitive: false });
      expect(ci).toEqual([
        { start: 0, end: 3, line: 1, col: 1, length: 3 },
        { start: 8, end: 11, line: 1, col: 9, length: 3 },
        { start: 19, end: 22, line: 2, col: 8, length: 3 },
      ]);

      const cs = findMatches(text, "foo", { caseSensitive: true });
      expect(cs).toHaveLength(2);
    });
  });
});
