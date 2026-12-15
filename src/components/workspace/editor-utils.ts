import type { WorkspaceFile } from "./types";

export const EDITOR_LINE_HEIGHT_PX = 20;
export const EDITOR_PADDING_TOP_PX = 12;
export const EDITOR_PADDING_BOTTOM_PX = 24;
export const EDITOR_PADDING_LEFT_PX = 12;

export const AUTO_CLOSE_PAIRS: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
  '"': '"',
  "'": "'",
  "`": "`",
};

const CLOSING_CHARS = new Set(Object.values(AUTO_CLOSE_PAIRS));

export interface LineCol {
  line: number;
  col: number;
}

export interface SelectionSlice {
  selectedCode: string;
  startLine: number;
  endLine: number;
  replaceStart: number;
  replaceEnd: number;
}

export interface FindMatch {
  start: number;
  end: number;
  line: number;
  col: number;
  length: number;
}

export function isPartialWorkspaceFile(file: WorkspaceFile | undefined): boolean {
  if (!file || file.isBinary) return false;
  if (file.truncated === true) return true;
  if (file.startLine !== undefined && file.startLine > 1) return true;
  if (
    file.endLine !== undefined &&
    file.totalLines !== undefined &&
    file.endLine < file.totalLines
  ) {
    return true;
  }
  return false;
}

export function offsetToLineCol(
  text: string,
  offset: number,
  lineOffset = 0,
): LineCol {
  const clamped = Math.max(0, Math.min(text.length, offset));
  let line = 1;
  let lastBreak = -1;
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lastBreak = i;
    }
  }
  return {
    line: line + lineOffset,
    col: clamped - lastBreak,
  };
}

/**
 * Line/col from a char offset using pre-split lines: walks line lengths
 * (≤ line count additions) instead of scanning every char.
 */
export function offsetToLineColFromLines(
  lines: string[],
  offset: number,
  lineOffset = 0,
): LineCol {
  if (lines.length === 0) return { line: 1 + lineOffset, col: 1 };
  let remaining = Math.max(0, offset);
  for (let i = 0; i < lines.length; i++) {
    const len = lines[i]!.length + 1; // +1 for the "\n" separator
    if (remaining < len) {
      return { line: i + 1 + lineOffset, col: remaining + 1 };
    }
    remaining -= len;
  }
  const last = lines[lines.length - 1] ?? "";
  return { line: lines.length + lineOffset, col: last.length + 1 };
}

/**
 * Incremental line splice: given the previous text/lines and the next text,
 * reuse unchanged line strings around the edited region instead of
 * re-splitting the whole file per keystroke.
 */
export function spliceLines(prevLines: string[], prevText: string, nextText: string): string[] {
  if (prevText === nextText) return prevLines;
  if (prevLines.length === 0) return nextText.split("\n");
  const minLen = Math.min(prevText.length, nextText.length);
  let start = 0;
  while (start < minLen && prevText.charCodeAt(start) === nextText.charCodeAt(start)) start++;
  let prevEnd = prevText.length;
  let nextEnd = nextText.length;
  while (
    prevEnd > start &&
    nextEnd > start &&
    prevText.charCodeAt(prevEnd - 1) === nextText.charCodeAt(nextEnd - 1)
  ) {
    prevEnd--;
    nextEnd--;
  }
  const locate = (at: number): { idx: number; lineStart: number } => {
    let lineStart = 0;
    for (let i = 0; i < prevLines.length; i++) {
      const lineEnd = lineStart + prevLines[i]!.length;
      if (at <= lineEnd) return { idx: i, lineStart };
      lineStart = lineEnd + 1;
    }
    const lastIdx = prevLines.length - 1;
    return { idx: lastIdx, lineStart: prevText.length - (prevLines[lastIdx]?.length ?? 0) };
  };
  const s = locate(start);
  const e = locate(prevEnd);
  const prefix = prevLines[s.idx]!.slice(0, start - s.lineStart);
  const suffix = prevLines[e.idx]!.slice(prevEnd - e.lineStart);
  const middle = (prefix + nextText.slice(start, nextEnd) + suffix).split("\n");
  return [...prevLines.slice(0, s.idx), ...middle, ...prevLines.slice(e.idx + 1)];
}

export function lineColToOffset(
  text: string,
  line: number,
  col: number,
  lineOffset = 0,
): number {
  const targetLocalLine = Math.max(1, line - lineOffset);
  let curLine = 1;
  let lineStart = 0;
  for (let i = 0; i < text.length; i++) {
    if (curLine === targetLocalLine) break;
    if (text.charCodeAt(i) === 10) {
      curLine++;
      lineStart = i + 1;
    }
  }
  const nextBreak = text.indexOf("\n", lineStart);
  const lineEnd = nextBreak === -1 ? text.length : nextBreak;
  return Math.max(lineStart, Math.min(lineEnd, lineStart + Math.max(0, col - 1)));
}

/**
 * Capture the exact span to pass to InlineAiLens so accepting never replaces
 * untouched parts of the file. When there is no explicit selection, captures a
 * bounded line window centered on the caret (or current line).
 */
export function getSelectionSlice(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  lineOffset = 0,
): SelectionSlice {
  const start = Math.max(0, Math.min(text.length, selectionStart));
  const end = Math.max(start, Math.min(text.length, selectionEnd));

  if (end > start) {
    const startPos = offsetToLineCol(text, start, lineOffset);
    const endPos = offsetToLineCol(
      text,
      end > start && text.charCodeAt(end - 1) === 10 ? end - 1 : end,
      lineOffset,
    );
    return {
      selectedCode: text.slice(start, end),
      startLine: startPos.line,
      endLine: Math.max(startPos.line, endPos.line),
      replaceStart: start,
      replaceEnd: end,
    };
  }

  // No explicit selection: capture up to 20 lines around the caret so AI has
  // local context while preserving an exact splice boundary.
  const lines = text.split("\n");
  const caret = offsetToLineCol(text, start, 0);
  const caretIdx = Math.max(0, Math.min(lines.length - 1, caret.line - 1));
  const sliceStartIdx = Math.max(0, caretIdx - 5);
  const sliceEndIdx = Math.min(lines.length - 1, caretIdx + 10);

  let replaceStart = 0;
  for (let i = 0; i < sliceStartIdx; i++) {
    replaceStart += lines[i].length + 1;
  }
  let replaceEnd = replaceStart;
  for (let i = sliceStartIdx; i <= sliceEndIdx; i++) {
    replaceEnd += lines[i].length + (i < sliceEndIdx ? 1 : 0);
  }

  return {
    selectedCode: text.slice(replaceStart, replaceEnd),
    startLine: lineOffset + sliceStartIdx + 1,
    endLine: lineOffset + sliceEndIdx + 1,
    replaceStart,
    replaceEnd,
  };
}

export function spliceTextRange(
  fullText: string,
  startOffset: number,
  endOffset: number,
  replacement: string,
): string {
  const s = Math.max(0, Math.min(fullText.length, startOffset));
  const e = Math.max(s, Math.min(fullText.length, endOffset));
  return fullText.slice(0, s) + replacement + fullText.slice(e);
}

export function applyTabIndent(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  shiftKey: boolean,
  indent = "  ",
): { value: string; selectionStart: number; selectionEnd: number } {
  if (selectionStart === selectionEnd && !shiftKey) {
    const value =
      text.slice(0, selectionStart) + indent + text.slice(selectionEnd);
    const nextPos = selectionStart + indent.length;
    return { value, selectionStart: nextPos, selectionEnd: nextPos };
  }

  const lineStart = text.lastIndexOf("\n", Math.max(0, selectionStart - 1)) + 1;
  const endSearchFrom =
    selectionEnd > selectionStart && text[selectionEnd - 1] === "\n"
      ? selectionEnd - 1
      : selectionEnd;
  const nextBreak = text.indexOf("\n", endSearchFrom);
  const lineEnd = nextBreak === -1 ? text.length : nextBreak;

  const block = text.slice(lineStart, lineEnd);
  const lines = block.split("\n");
  let firstLineDelta = 0;
  let totalDelta = 0;

  const updated = lines.map((line, idx) => {
    if (!shiftKey) {
      if (idx === 0) firstLineDelta = indent.length;
      totalDelta += indent.length;
      return indent + line;
    }
    let removed = 0;
    if (line.startsWith(indent)) {
      removed = indent.length;
    } else if (line.startsWith("\t")) {
      removed = 1;
    } else {
      const m = line.match(/^ +/);
      if (m) removed = Math.min(m[0].length, indent.length);
    }
    if (idx === 0) firstLineDelta = -removed;
    totalDelta -= removed;
    return line.slice(removed);
  });

  const value = text.slice(0, lineStart) + updated.join("\n") + text.slice(lineEnd);
  if (selectionStart === selectionEnd) {
    const pos = Math.max(lineStart, selectionStart + firstLineDelta);
    return { value, selectionStart: pos, selectionEnd: pos };
  }
  const newStart = Math.max(lineStart, selectionStart + firstLineDelta);
  const newEnd = Math.max(newStart, selectionEnd + totalDelta);
  return { value, selectionStart: newStart, selectionEnd: newEnd };
}

export function applyAutoClosePair(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  key: string,
): { value: string; selectionStart: number; selectionEnd: number } | null {
  if (
    selectionStart === selectionEnd &&
    CLOSING_CHARS.has(key) &&
    text[selectionStart] === key
  ) {
    return {
      value: text,
      selectionStart: selectionStart + 1,
      selectionEnd: selectionStart + 1,
    };
  }

  const close = AUTO_CLOSE_PAIRS[key];
  if (!close) return null;

  if (selectionEnd > selectionStart) {
    const inner = text.slice(selectionStart, selectionEnd);
    const value =
      text.slice(0, selectionStart) + key + inner + close + text.slice(selectionEnd);
    return {
      value,
      selectionStart: selectionStart + 1,
      selectionEnd: selectionEnd + 1,
    };
  }

  const nextChar = text[selectionStart] ?? "";
  // Avoid auto-pairing quotes/parens immediately before word characters
  if (nextChar && !/[\s)\]},;:]/.test(nextChar)) {
    return null;
  }

  // Avoid doubling quote right after identifier/escape (e.g. `don't`, `\"`)
  const prevChar = selectionStart > 0 ? text[selectionStart - 1] : "";
  if (
    (key === "'" || key === '"' || key === "`") &&
    prevChar &&
    (/[a-zA-Z0-9_\\]/.test(prevChar))
  ) {
    return null;
  }

  const value =
    text.slice(0, selectionStart) + key + close + text.slice(selectionEnd);
  return {
    value,
    selectionStart: selectionStart + 1,
    selectionEnd: selectionStart + 1,
  };
}

export function applyPairBackspace(
  text: string,
  selectionStart: number,
  selectionEnd: number,
): { value: string; selectionStart: number; selectionEnd: number } | null {
  if (selectionStart !== selectionEnd || selectionStart <= 0) return null;
  const prev = text[selectionStart - 1];
  const next = text[selectionStart];
  if (AUTO_CLOSE_PAIRS[prev] === next) {
    const value = text.slice(0, selectionStart - 1) + text.slice(selectionStart + 1);
    return {
      value,
      selectionStart: selectionStart - 1,
      selectionEnd: selectionStart - 1,
    };
  }
  return null;
}

export function applyEnterAutoIndent(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  indentUnit = "  ",
): { value: string; selectionStart: number; selectionEnd: number } {
  const lineStart = text.lastIndexOf("\n", Math.max(0, selectionStart - 1)) + 1;
  const beforeCursorOnLine = text.slice(lineStart, selectionStart);
  const indentMatch = beforeCursorOnLine.match(/^[ \t]*/);
  const baseIndent = indentMatch ? indentMatch[0] : "";
  const trimmedEnd = beforeCursorOnLine.trimEnd();
  const lastNonSpace = trimmedEnd[trimmedEnd.length - 1] ?? "";
  const nextChar = text[selectionEnd] ?? "";

  const shouldIndent =
    lastNonSpace === "{" ||
    lastNonSpace === "[" ||
    lastNonSpace === "(" ||
    lastNonSpace === ":";

  if (
    (lastNonSpace === "{" && nextChar === "}") ||
    (lastNonSpace === "[" && nextChar === "]") ||
    (lastNonSpace === "(" && nextChar === ")")
  ) {
    const inserted = `\n${baseIndent}${indentUnit}\n${baseIndent}`;
    const value =
      text.slice(0, selectionStart) + inserted + text.slice(selectionEnd);
    const caret = selectionStart + 1 + baseIndent.length + indentUnit.length;
    return { value, selectionStart: caret, selectionEnd: caret };
  }

  const extra = shouldIndent ? indentUnit : "";
  const inserted = `\n${baseIndent}${extra}`;
  const value = text.slice(0, selectionStart) + inserted + text.slice(selectionEnd);
  const caret = selectionStart + inserted.length;
  return { value, selectionStart: caret, selectionEnd: caret };
}

export function findMatches(
  text: string,
  query: string,
  opts?: { caseSensitive?: boolean; maxMatches?: number },
): FindMatch[] {
  if (!query) return [];
  const caseSensitive = opts?.caseSensitive ?? false;
  const maxMatches = opts?.maxMatches ?? 5000;
  const hay = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  if (!needle) return [];

  const matches: FindMatch[] = [];
  let line = 1;
  let lastBreak = -1;
  let pos = 0;

  // Scan line tracking once in O(N) while finding occurrences
  let idx = hay.indexOf(needle, pos);
  while (idx !== -1 && matches.length < maxMatches) {
    for (let i = pos; i < idx; i++) {
      if (text.charCodeAt(i) === 10) {
        line++;
        lastBreak = i;
      }
    }
    matches.push({
      start: idx,
      end: idx + query.length,
      line,
      col: idx - lastBreak,
      length: query.length,
    });
    pos = idx;
    idx = hay.indexOf(needle, idx + Math.max(1, needle.length));
  }
  return matches;
}
