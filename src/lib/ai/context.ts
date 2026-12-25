/**
 * Two-stage context window management for the agent loop:
 * Prunes older tool outputs past the protection window, then applies LLM compaction if needed.
 */

export {
  type ContextConfig,
  type ContextBudget,
  type CompactionTriggerDecision,
  type CompactionTriggerReason,
  DEFAULT_CONTEXT_CONFIG,
  CONTEXT_PERCENT_BOUNDS,
  TOOL_OUTPUT_CLEARED,
  COMPACTION_TRIGGER_RATIO,
  DEFAULT_TARGET_RATIO,
  PRESERVE_RECENT_RATIO,
  percentOfWindow,
  resolveOutputCapTokens,
  resolveCompactionBufferTokens,
  resolvePruneProtectTokens,
  resolveUsableInputTokens,
  resolvePreserveRecentBudget,
  resolveEffectiveMaxInputBudget,
  resolveOllamaNumCtx,
  computeContextBudget,
  isContextOverflow,
  shouldTriggerCompaction,
  hasContextHeadroom,
} from "./context-budget";

import {
  type ContextConfig,
  type ContextBudget,
  DEFAULT_CONTEXT_CONFIG,
  TOOL_OUTPUT_CLEARED,
  PRESERVE_RECENT_RATIO,
  percentOfWindow,
  resolvePreserveRecentBudget,
  resolvePruneProtectTokens,
  resolveUsableInputTokens,
  computeContextBudget,
  isContextOverflow,
} from "./context-budget";

export interface MessageTokenEstimateTarget {
  role?: string;
  content?: string | null;
  toolCalls?: Array<{ name?: string; arguments?: string; args?: unknown; id?: string }> | string | null;
  thinking?: string | null;
  /**
   * Only the latest iteration's reasoning segment. When set (even to ""),
   * it replaces `thinking` for cost purposes: accumulated multi-iteration
   * rows store every iteration's reasoning concatenated, but the wire
   * builders only ever send the latest segment.
   */
  latestThinking?: string | null;
  /**
   * Parsed segment list when available (unknown-typed to coexist with the
   * DB JSON-string `segments` column on row-shaped targets). Rows with
   * tool_call segments are wire-emitted per segment, so their full
   * thinking is sent and must be counted.
   */
  segments?: unknown;
  attachments?: Array<unknown> | string | null;
  /** Wire timestamp anchor (main loop: Date; subagents: epoch ms). */
  createdAt?: Date | number;
}

/**
 * Stable signature of a tool result for doom-loop output-streak detection:
 * same tool returning byte-identical output repeatedly (even with varying
 * arguments) is a non-progress loop. Cheap djb2 over the content.
 */
export function toolOutputSignature(toolName: string, content: string): string {
  let hash = 5381;
  for (let i = 0; i < content.length; i++) {
    hash = ((hash << 5) + hash + content.charCodeAt(i)) | 0;
  }
  return `${toolName}:${content.length}:${hash >>> 0}`;
}

/** Chat framing overhead (role markers, separators) charged per non-empty message. */
const MESSAGE_FRAMING_TOKENS = 4;
/** `[YYYY-MM-DD HH:mm] ` marker the wire converters prepend to user/tool turns. */
const TIME_MARKER_TOKENS = 9;

export interface CompactionCutMessage extends MessageTokenEstimateTarget {
  role: string;
  content: string;
}

/**
 * Accurate message token estimation accounting for multi-part payloads.
 * Measures `content`, `thinking`, `toolCalls` arguments/JSON, and `attachments`
 * to prevent token undercounting during multi-step tool execution turns.
 */
export function estimateMessageTokens(
  m: MessageTokenEstimateTarget,
  model?: string,
): number {
  if (!m) return 0;
  let tokens = estimateTokens(m.content ?? "", model);
  // Segments may arrive parsed (LoadedMessage) or as stored JSON (CachedRow /
  // DB rows on compaction-planning paths) — normalize once.
  let parsedSegments: Array<{ kind?: unknown; content?: unknown }> | null = null;
  if (Array.isArray(m.segments)) {
    parsedSegments = m.segments as Array<{ kind?: unknown; content?: unknown }>;
  } else if (typeof m.segments === "string" && m.segments) {
    try {
      const parsed = JSON.parse(m.segments);
      if (Array.isArray(parsed)) parsedSegments = parsed;
    } catch {
      /* fall through to thinking-column estimate */
    }
  }
  const hasToolSegments = parsedSegments?.some((s) => s?.kind === "tool_call") ?? false;
  let thinkText: string | null | undefined;
  if (hasToolSegments && parsedSegments) {
    // Segment-ordered builders send the sum of thinking-segment contents.
    thinkText = parsedSegments
      .filter((s) => s?.kind === "thinking" && typeof s.content === "string")
      .map((s) => s.content as string)
      .join("");
  } else {
    thinkText = typeof m.latestThinking === "string" ? m.latestThinking : m.thinking;
  }
  if (thinkText) {
    tokens += estimateTokens(thinkText, model);
  }
  if (m.toolCalls) {
    const countCall = (tc: { name?: string; arguments?: string; args?: unknown }): void => {
      // Parsed calls carry `args` (object); the wire sends its JSON form.
      // Stored `result` payloads are never sent — excluded here.
      const argsText =
        typeof tc.arguments === "string"
          ? tc.arguments
          : tc.args !== undefined && tc.args !== null
            ? JSON.stringify(tc.args)
            : "";
      tokens += estimateTokens(tc.name ?? "", model) + estimateTokens(argsText, model) + 8;
    };
    if (typeof m.toolCalls === "string") {
      // Stored JSON form embeds results — count name+args only, like the
      // array branch, instead of the whole blob (double-counts results).
      let parsedCalls: unknown = null;
      try {
        parsedCalls = JSON.parse(m.toolCalls);
      } catch {
        /* fall back to raw string estimate */
      }
      if (Array.isArray(parsedCalls)) {
        for (const tc of parsedCalls) {
          if (tc && typeof tc === "object") countCall(tc as never);
        }
      } else {
        tokens += estimateTokens(m.toolCalls, model);
      }
    } else if (Array.isArray(m.toolCalls)) {
      for (const tc of m.toolCalls) {
        if (!tc) continue;
        countCall(tc);
      }
    }
  }
  if (m.attachments) {
    if (typeof m.attachments === "string") {
      tokens += estimateTokens(m.attachments, model);
    } else {
      tokens += estimateTokens(JSON.stringify(m.attachments), model);
    }
  }
  if (tokens === 0) return 0;
  // Charge the wire framing the converters actually emit — role framing on
  // every message, plus the timestamp marker on user/tool turns — so budget
  // decisions see the same token count the provider will. The undercount is
  // ~13 tokens per stamped message, which is material on small local windows
  // with long tool histories.
  tokens += MESSAGE_FRAMING_TOKENS;
  if (
    (m.role === "user" || m.role === "tool") &&
    !isCompactionMarker(m.content ?? "") &&
    formatMessageTime(m.createdAt instanceof Date ? m.createdAt : typeof m.createdAt === "number" ? new Date(m.createdAt) : undefined)
  ) {
    tokens += TIME_MARKER_TOKENS;
  }
  return tokens;
}

/**
 * True when the message IS a compaction summary: the marker must anchor the
 * content (modulo leading whitespace). A quoted marker mid-message (user
 * pasting compaction code/logs) must never be treated as the summary —
 * detection is anchored; `extractCompactionSummary` stays tolerant.
 */
export function isCompactionMarker(content: string): boolean {
  return /^\s*<context_summary(?:\s+[^>]*)?>/i.test(content);
}

/**
 * Extracts raw markdown content from within a `<context_summary>...</context_summary>` block.
 * Anything after the closing tag (retained file state) is intentionally hidden.
 */
export function extractCompactionSummary(content: string | null | undefined): string {
  if (!content) return "";
  const parsed = parseRetainedFilesBlockDetailed(content);
  const withoutRetained =
    parsed.end > 0
      ? content.slice(0, parsed.start) + content.slice(parsed.end)
      : content;
  const openMatch = withoutRetained.match(/^\s*<context_summary(?:\s+[^>]*)?>/i);
  if (openMatch) {
    const closeIdx = withoutRetained.toLowerCase().lastIndexOf("</context_summary>");
    if (closeIdx >= openMatch[0].length) {
      return withoutRetained.slice(openMatch[0].length, closeIdx).trim();
    }
  }
  return withoutRetained
    .replace(/<context_summary(?:\s+[^>]*)?>/gi, "")
    .replace(/<\/context_summary>/gi, "")
    .trim();
}

export type RetainedFileSource = "read" | "write" | "edit";

export interface RetainedFilePartialRange {
  startLine: number;
  endLine: number;
  totalLines?: number;
}

export interface RetainedFileEntry {
  path: string;
  content: string;
  source: RetainedFileSource;
  lines?: number;
  partial?: RetainedFilePartialRange;
}

export interface RetainedFileSourceMessage {
  role: string;
  content?: string | null;
  toolCallId?: string | null;
  toolCalls?: unknown;
}

interface RetainedFileSnapshot extends RetainedFileEntry {
  seq: number;
  visibleInTail: boolean;
}

/** Share of the usable input budget retained file snapshots may consume. */
export const RETAINED_FILES_BUDGET_RATIO = 0.2;
/** Post-compaction target ceiling (below the 95% compaction trigger). */
const POST_COMPACTION_SAFE_RATIO = 0.85;

/**
 * Token budget for retained file snapshots: bounded by a share of the usable
 * budget and by the slack left under the post-compaction ceiling after the
 * system prompt, summary, task anchor, and preserved tail are accounted for.
 */
export function resolveRetainedFilesTokenBudget(opts: {
  usableInputBudget: number;
  summaryTokens: number;
  preservedTailTokens: number;
  systemTokens?: number;
  anchorTokens?: number;
}): number {
  if (!Number.isFinite(opts.usableInputBudget) || opts.usableInputBudget <= 0) return 0;
  const ceiling = Math.floor(opts.usableInputBudget * POST_COMPACTION_SAFE_RATIO);
  const slack =
    ceiling -
    Math.max(0, opts.systemTokens ?? 0) -
    Math.max(0, opts.summaryTokens) -
    Math.max(0, opts.preservedTailTokens) -
    Math.max(0, opts.anchorTokens ?? 0);
  return Math.max(
    0,
    Math.min(Math.floor(opts.usableInputBudget * RETAINED_FILES_BUDGET_RATIO), slack),
  );
}

export function formatCompactionSummaryContent(summaryText: string, retainedBlock?: string): string {
  const base = `<context_summary compacted="true">\n${summaryText}\n</context_summary>`;
  return retainedBlock ? `${base}\n${retainedBlock}` : base;
}

function countSnapshotLines(content: string): number {
  if (content.length === 0) return 0;
  const newlines = content.match(/\n/g)?.length ?? 0;
  return content.endsWith("\n") ? newlines : newlines + 1;
}

function normalizeRetainedPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const p = raw.trim().replace(/\\/g, "/");
  if (!p) return null;
  const driveMatch = /^([A-Za-z]:)(\/.*|$)/.exec(p);
  const prefix = driveMatch ? driveMatch[1].toLowerCase() : "";
  const rest = driveMatch ? driveMatch[2] : p;
  const isAbsolute = rest.startsWith("/");
  const segments: string[] = [];
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else if (!isAbsolute) {
        segments.push("..");
      }
      continue;
    }
    segments.push(seg);
  }
  const normalized = `${prefix}${isAbsolute ? "/" : ""}${segments.join("/")}`;
  return normalized || null;
}

function parseObject(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* not JSON */
    }
  }
  return null;
}

function parseToolCallEntries(raw: unknown): Array<Record<string, unknown>> {
  let list: unknown = raw;
  if (typeof raw === "string" && raw.trim()) {
    try {
      list = JSON.parse(raw) as unknown;
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list.filter(
    (item): item is Record<string, unknown> => !!item && typeof item === "object",
  );
}

function toolCallArgs(tc: Record<string, unknown>): Record<string, unknown> | null {
  return parseObject(tc.args) ?? parseObject(tc.arguments);
}

const FILE_TOOL_PATH_KEYS = [
  "path",
  "filePath",
  "file_path",
  "file",
  "filename",
  "targetFile",
  "TargetFile",
] as const;

function toolArgPath(args: Record<string, unknown> | null): string | null {
  if (!args) return null;
  for (const key of FILE_TOOL_PATH_KEYS) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

function firstStringArg(args: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string") return value;
  }
  return null;
}

function replaceArgValue(args: Record<string, unknown>): string | null {
  for (const key of ["replace", "new_string", "newText", "replacement", "ReplacementContent"] as const) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return null;
}

function replaceAllArg(args: Record<string, unknown>): boolean {
  return args.replaceAll === true || args.all === true || args.AllowMultiple === true;
}

function writeContentArg(args: Record<string, unknown>): string | null {
  for (const key of ["content", "contents", "text", "data", "code", "file_content", "CodeContent"] as const) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }
  return null;
}

function toolResultHasError(result: Record<string, unknown>): boolean {
  if (result.ok === false || result.success === false || result.isError === true) return true;
  if (typeof result.error === "string") return result.error.trim().length > 0;
  return Boolean(result.error);
}

function plainTextResultHasError(text: string): boolean {
  return /(?:^|\r?\n)\s*(?:error|failed|exception)\s*:/i.test(text);
}

function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Serializes one retained snapshot with a length-prefixed body so arbitrary file text round-trips exactly. */
function serializeRetainedEntry(entry: RetainedFileEntry): string {
  const header = JSON.stringify({
    path: entry.path,
    source: entry.source,
    ...(entry.lines !== undefined ? { lines: entry.lines } : {}),
    ...(entry.partial ? { partial: entry.partial } : {}),
    chars: entry.content.length,
  });
  return `<<<FILE ${header}>>>\n${entry.content}\n`;
}

function wrapRetainedEntries(entries: RetainedFileEntry[]): string {
  return `<retained_files>\n${entries.map(serializeRetainedEntry).join("")}<<<END>>>\n</retained_files>`;
}

function parseRetainedFilesAt(
  content: string,
  blockStart: number,
): { entries: RetainedFileEntry[]; start: number; end: number } {
  const result: RetainedFileEntry[] = [];
  const tag = "<retained_files>";
  let pos = blockStart + tag.length;
  if (content[pos] === "\r") pos++;
  if (content[pos] === "\n") pos++;
  while (pos < content.length) {
    if (content.startsWith("<<<END>>>", pos)) {
      const footerMatch = /^<<<END>>>\r?\n<\/retained_files>\s*$/.exec(content.slice(pos));
      if (!footerMatch) break;
      return { entries: result, start: blockStart, end: pos + footerMatch[0].length };
    }
    const prefix = "<<<FILE ";
    if (!content.startsWith(prefix, pos)) break;
    const lfHeaderEnd = content.indexOf(">>>\n", pos + prefix.length);
    const crlfHeaderEnd = content.indexOf(">>>\r\n", pos + prefix.length);
    const useCrlf = crlfHeaderEnd >= 0 && (lfHeaderEnd < 0 || crlfHeaderEnd < lfHeaderEnd);
    const headerEnd = useCrlf ? crlfHeaderEnd : lfHeaderEnd;
    if (headerEnd < 0) break;
    let header: Record<string, unknown>;
    try {
      header = JSON.parse(content.slice(pos + prefix.length, headerEnd)) as Record<string, unknown>;
    } catch {
      break;
    }
    const path = normalizeRetainedPath(header?.path);
    const chars = header?.chars;
    if (!path || typeof chars !== "number" || !Number.isInteger(chars) || chars < 0) break;
    const bodyStart = headerEnd + (useCrlf ? 5 : 4);
    if (bodyStart + chars > content.length) break;
    const body = content.slice(bodyStart, bodyStart + chars);
    pos = bodyStart + chars;
    if (content[pos] === "\r") pos++;
    if (content[pos] === "\n") pos++;
    const partialRaw = parseObject(header.partial);
    const partial =
      partialRaw &&
      numberField(partialRaw.startLine) !== undefined &&
      numberField(partialRaw.endLine) !== undefined
        ? {
            startLine: numberField(partialRaw.startLine)!,
            endLine: numberField(partialRaw.endLine)!,
            ...(numberField(partialRaw.totalLines) !== undefined
              ? { totalLines: numberField(partialRaw.totalLines) }
              : {}),
          }
        : undefined;
    result.push({
      path,
      content: body,
      source: header.source === "write" || header.source === "edit" ? header.source : "read",
      ...(numberField(header.lines) !== undefined ? { lines: numberField(header.lines) } : {}),
      ...(partial ? { partial } : {}),
    });
  }
  return { entries: [], start: blockStart, end: 0 };
}

function parseRetainedFilesBlockDetailed(content: string | null | undefined): {
  entries: RetainedFileEntry[];
  start: number;
  end: number;
} {
  if (!content) return { entries: [], start: 0, end: 0 };
  const tag = "<retained_files>";
  const isSummaryMsg = /^\s*<context_summary(?:\s+[^>]*)?>/i.test(content);
  const candidates: number[] = [];
  for (let idx = content.indexOf(tag); idx >= 0; idx = content.indexOf(tag, idx + tag.length)) {
    candidates.push(idx);
  }
  // Summary prose or file bodies may quote the tag or </context_summary>;
  // the real appended block parses cleanly to EOF and, on compaction markers,
  // immediately follows the closing </context_summary> tag.
  for (let i = candidates.length - 1; i >= 0; i--) {
    const start = candidates[i];
    if (isSummaryMsg && !/<\/context_summary>\s*$/i.test(content.slice(0, start))) {
      continue;
    }
    const parsed = parseRetainedFilesAt(content, start);
    if (parsed.end > 0 && content.slice(parsed.end).trim().length === 0) return parsed;
  }
  return { entries: [], start: 0, end: 0 };
}

/** Parses the hidden retained file block appended after a compaction summary. */
export function parseRetainedFilesBlock(content: string | null | undefined): RetainedFileEntry[] {
  return parseRetainedFilesBlockDetailed(content).entries;
}

function parseLegacyReadFileResult(inner: string): {
  path: string;
  content: string;
  full: boolean;
  startLine?: number;
  endLine?: number;
  totalLines?: number;
} | null {
  const match = inner.match(
    /^File: (.+?) \((.*?)\)\r?\n\r?\n--- FILE CONTENT START ---\r?\n([\s\S]*?)\r?\n--- FILE CONTENT END ---/,
  );
  if (!match) return null;
  const meta = match[2];
  const totals = meta.match(/(\d+) lines(?: of (\d+))?/);
  const range = meta.match(/(?:^|,\s*)lines\s+(\d+)-(\d+)(?:\s+of\s+(\d+))?/);
  const shownLines = totals ? Number(totals[1]) : undefined;
  const startLine = range ? Number(range[1]) : 1;
  const endLine = range ? Number(range[2]) : shownLines;
  const totalLines = range?.[3]
    ? Number(range[3])
    : totals?.[2]
      ? Number(totals[2])
      : shownLines;
  const full =
    startLine === 1 &&
    (totalLines === undefined ||
      (endLine !== undefined
        ? endLine === totalLines
        : shownLines !== undefined && shownLines === totalLines));
  return {
    path: match[1],
    content: match[3],
    full,
    startLine: full ? undefined : startLine,
    endLine: full ? undefined : endLine,
    totalLines,
  };
}

function applyEditArgs(content: string, args: Record<string, unknown>): string | null {
  const find = firstStringArg(args, ["find", "old_string", "oldText", "search", "TargetContent"]);
  const replace = replaceArgValue(args);
  if (find === null || find.length === 0 || replace === null) return null;
  if (replaceAllArg(args)) return content.split(find).join(replace);
  const idx = content.indexOf(find);
  if (idx < 0) return null;
  return content.slice(0, idx) + replace + content.slice(idx + find.length);
}

function extractRetainedSnapshots(
  messages: RetainedFileSourceMessage[],
  tailStartIndex?: number,
): Map<string, RetainedFileSnapshot> {
  const files = new Map<string, RetainedFileSnapshot>();
  const metaById = new Map<string, { name: string; args: Record<string, unknown> | null }>();
  const embeddedApplied = new Set<string>();
  const tailToolCallIds = new Set<string>();
  if (tailStartIndex !== undefined) {
    for (let idx = Math.max(0, tailStartIndex); idx < messages.length; idx++) {
      const m = messages[idx];
      if (m.role === "tool" && typeof m.toolCallId === "string" && m.toolCallId) {
        tailToolCallIds.add(m.toolCallId);
      }
    }
  }
  let seq = 0;

  const nextSeq = (): number => ++seq;
  const setFull = (
    pathRaw: unknown,
    content: string,
    source: RetainedFileSource,
    opts?: { lines?: number; visibleInTail?: boolean },
  ): void => {
    const path = normalizeRetainedPath(pathRaw);
    if (!path) return;
    files.set(path, {
      path,
      content,
      source,
      lines: opts?.lines ?? countSnapshotLines(content),
      seq: nextSeq(),
      visibleInTail: opts?.visibleInTail === true,
    });
  };
  const setRead = (
    pathRaw: unknown,
    content: string,
    meta: {
      full: boolean;
      lines?: number;
      startLine?: number;
      endLine?: number;
      totalLines?: number;
    },
    visibleInTail: boolean,
  ): void => {
    const path = normalizeRetainedPath(pathRaw);
    if (!path) return;
    const existing = files.get(path);
    if (!meta.full) {
      if (existing && !existing.partial) return;
      if (meta.startLine === undefined || meta.endLine === undefined) {
        // Partial verdict without a known range: the content itself is the
        // best state available, so keep it as a full snapshot.
        setFull(path, content, "read", { lines: meta.lines, visibleInTail });
        return;
      }
      files.set(path, {
        path,
        content,
        source: "read",
        lines: meta.lines ?? countSnapshotLines(content),
        partial: {
          startLine: meta.startLine,
          endLine: meta.endLine,
          ...(meta.totalLines !== undefined ? { totalLines: meta.totalLines } : {}),
        },
        seq: nextSeq(),
        visibleInTail,
      });
      return;
    }
    setFull(path, content, "read", { lines: meta.lines, visibleInTail });
  };
  const applyArgsFallback = (
    toolName: string,
    args: Record<string, unknown> | null,
    visibleInTail: boolean,
  ): void => {
    if (!args) return;
    const path = normalizeRetainedPath(toolArgPath(args));
    if (!path) return;
    if (toolName === "write_file") {
      const content = writeContentArg(args);
      if (content !== null) {
        setFull(path, content, "write", { visibleInTail });
      } else {
        files.delete(path);
      }
      return;
    }
    const existing = files.get(path);
    if (!existing || existing.partial) {
      files.delete(path);
      return;
    }
    if (toolName === "edit_file") {
      const next = applyEditArgs(existing.content, args);
      if (next === null) files.delete(path);
      else setFull(path, next, "edit", { visibleInTail });
      return;
    }
    if (toolName === "multi_edit") {
      if (!Array.isArray(args.edits)) {
        files.delete(path);
        return;
      }
      let content = existing.content;
      for (const rawEdit of args.edits) {
        const edit = parseObject(rawEdit);
        if (!edit) {
          files.delete(path);
          return;
        }
        const next = applyEditArgs(content, edit);
        if (next === null) {
          files.delete(path);
          return;
        }
        content = next;
      }
      setFull(path, content, "edit", { visibleInTail });
    }
  };
  const applyResult = (
    toolName: string,
    result: Record<string, unknown>,
    args: Record<string, unknown> | null,
    visibleInTail: boolean,
  ): void => {
    if (toolResultHasError(result)) return;
    const path = normalizeRetainedPath(result.path) ?? normalizeRetainedPath(toolArgPath(args));
    if (toolName === "read_file") {
      if (typeof result.content !== "string") return;
      const startLine = numberField(result.startLine);
      const endLine = numberField(result.endLine);
      const totalLines = numberField(result.totalLines);
      const lineCount = numberField(result.lines);
      const truncated = result.truncated === true;
      const full =
        !truncated &&
        (startLine === undefined || startLine === 1) &&
        (totalLines === undefined ||
          (endLine !== undefined
            ? endLine === totalLines
            : lineCount === undefined || lineCount === totalLines));
      setRead(
        path,
        result.content,
        {
          full,
          lines: lineCount,
          startLine,
          endLine,
          totalLines,
        },
        visibleInTail,
      );
      return;
    }
    if (toolName === "write_file" || toolName === "edit_file" || toolName === "multi_edit") {
      if (typeof result.newContent === "string") {
        setFull(path, result.newContent, toolName === "write_file" ? "write" : "edit", {
          lines: countSnapshotLines(result.newContent),
          visibleInTail,
        });
      } else {
        applyArgsFallback(toolName, args, visibleInTail);
      }
    }
  };

  for (let idx = 0; idx < messages.length; idx++) {
    const msg = messages[idx];
    const content = typeof msg.content === "string" ? msg.content : "";
    const inTail = tailStartIndex !== undefined && idx >= tailStartIndex;

    if (msg.role === "user" && isCompactionMarker(content)) {
      for (const entry of parseRetainedFilesBlock(content)) {
        const path = normalizeRetainedPath(entry.path);
        if (!path) continue;
        files.set(path, {
          ...entry,
          path,
          seq: nextSeq(),
          visibleInTail: false,
        });
      }
      continue;
    }

    if (msg.role === "assistant") {
      for (const tc of parseToolCallEntries(msg.toolCalls)) {
        const name = typeof tc.name === "string" ? tc.name : "";
        if (!name) continue;
        const id = typeof tc.id === "string" ? tc.id : undefined;
        const args = toolCallArgs(tc);
        if (id) metaById.set(id, { name, args });
        const result = parseObject(tc.result);
        if (!result) continue;
        const status = typeof tc.status === "string" ? tc.status : "";
        if (status === "error" || toolResultHasError(result)) continue;
        if (
          name === "read_file" ||
          name === "write_file" ||
          name === "edit_file" ||
          name === "multi_edit"
        ) {
          const visibleInTail = inTail || (id !== undefined && tailToolCallIds.has(id));
          applyResult(name, result, args, visibleInTail);
          if (id) embeddedApplied.add(id);
        }
      }
      continue;
    }

    if (msg.role !== "tool") continue;
    let inner = content;
    let attrName = "";
    let okAttr = true;
    const wrapped = content.match(/^\s*<tool_result\b([^>]*)>([\s\S]*?)<\/tool_result>\s*$/i);
    if (wrapped) {
      const attrs = wrapped[1];
      inner = wrapped[2];
      const nameMatch = attrs.match(/\btool="([^"]*)"/i);
      if (nameMatch) attrName = nameMatch[1];
      if (/\bok="false"/i.test(attrs)) okAttr = false;
    }
    const meta = msg.toolCallId ? metaById.get(msg.toolCallId) : undefined;
    const toolName = meta?.name ?? attrName;
    if (!toolName) continue;
    if (!okAttr) continue;
    if (msg.toolCallId && embeddedApplied.has(msg.toolCallId)) continue;
    const trimmed = inner.trim();
    const jsonResult = trimmed.startsWith("{") ? parseObject(trimmed) : null;
    if (jsonResult) {
      applyResult(toolName, jsonResult, meta?.args ?? null, inTail);
      continue;
    }
    if (toolName === "read_file") {
      const parsed = parseLegacyReadFileResult(inner);
      if (parsed) {
        setRead(
          parsed.path,
          parsed.content,
          {
            full: parsed.full,
            startLine: parsed.startLine,
            endLine: parsed.endLine,
            totalLines: parsed.totalLines,
          },
          inTail,
        );
        continue;
      }
    }
    if (toolName === "write_file" || toolName === "edit_file" || toolName === "multi_edit") {
      if (plainTextResultHasError(inner)) continue;
      applyArgsFallback(toolName, meta?.args ?? null, inTail);
    }
  }
  return files;
}

export interface BuildRetainedFilesOptions {
  maxTokens?: number;
  model?: string;
  /** Index where the preserved recent tail starts; file states visible there are not duplicated. */
  tailStartIndex?: number;
  /** Optional scrubber applied before computing length-prefixed `chars` headers. */
  scrub?: (content: string) => string;
}

/** Builds the hidden `<retained_files>` block holding latest repo file snapshots from history. */
export function buildRetainedFilesBlock(
  messages: RetainedFileSourceMessage[],
  opts: BuildRetainedFilesOptions = {},
): { block: string; files: number; tokens: number } {
  const budget =
    typeof opts.maxTokens === "number" && Number.isFinite(opts.maxTokens)
      ? Math.max(0, Math.floor(opts.maxTokens))
      : Number.POSITIVE_INFINITY;
  if (budget <= 0) return { block: "", files: 0, tokens: 0 };
  const snapshots = extractRetainedSnapshots(messages, opts.tailStartIndex).values();
  const candidates = Array.from(snapshots)
    .filter((entry) => !entry.visibleInTail)
    .map((entry) => (opts.scrub ? { ...entry, content: opts.scrub(entry.content) } : entry));
  if (candidates.length === 0) return { block: "", files: 0, tokens: 0 };
  // Modified files outrank reads; within a tier the most recently touched wins.
  candidates.sort((a, b) => {
    const aModified = a.source === "read" ? 0 : 1;
    const bModified = b.source === "read" ? 0 : 1;
    if (aModified !== bModified) return bModified - aModified;
    return b.seq - a.seq;
  });
  const emptyTokens = estimateTokens(wrapRetainedEntries([]), opts.model);
  if (emptyTokens > budget) return { block: "", files: 0, tokens: 0 };
  let used = emptyTokens;
  const chosen: RetainedFileSnapshot[] = [];
  for (const entry of candidates) {
    if (used >= budget) break;
    const cost = estimateTokens(serializeRetainedEntry(entry), opts.model);
    if (used + cost > budget) continue;
    chosen.push(entry);
    used += cost;
  }
  if (chosen.length === 0) return { block: "", files: 0, tokens: 0 };
  let block = wrapRetainedEntries([...chosen].sort((a, b) => a.seq - b.seq));
  let tokens = estimateTokens(block, opts.model);
  while (tokens > budget && chosen.length > 0) {
    chosen.pop();
    if (chosen.length === 0) return { block: "", files: 0, tokens: 0 };
    block = wrapRetainedEntries([...chosen].sort((a, b) => a.seq - b.seq));
    tokens = estimateTokens(block, opts.model);
  }
  return { block, files: chosen.length, tokens };
}

interface CompactionTurn {
  start: number;
  end: number;
}

/** Group messages into turns (user → next user), skipping compaction markers. */
function groupTurns<T extends CompactionCutMessage>(messages: T[]): CompactionTurn[] {
  const turns: CompactionTurn[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "user" || isCompactionMarker(m.content)) continue;
    turns.push({ start: i, end: messages.length });
  }
  for (let i = 0; i < turns.length - 1; i++) {
    turns[i].end = turns[i + 1].start;
  }
  return turns;
}

/**
 * Largest-fit split of one turn (opencode `splitTurn`): earliest index whose
 * suffix fits `budget`. Tool-role starts are skipped so tool_call/tool_result
 * pairs never straddle the cut. Runs in O(turn length).
 */
function splitTurn<T extends CompactionCutMessage>(
  messages: T[],
  turn: CompactionTurn,
  budget: number,
  estimate: (idx: number) => number,
): number | null {
  if (budget <= 0 || turn.end - turn.start <= 1) return null;
  let size = 0;
  let bestStart: number | null = null;
  for (let i = turn.end - 1; i > turn.start; i--) {
    size += estimate(i);
    if (size > budget) break;
    if (messages[i].role !== "tool") {
      bestStart = i;
    }
  }
  return bestStart;
}

/**
 * OpenCode-compatible preserved-tail planning (opencode `select()`): keeps
 * whole recent turns verbatim while they fit `preserveTokens`, splitting the
 * oldest boundary turn to fill the remainder. `tailTurns` is a minimum
 * guarantee, not a ceiling — a large model with a large preserve budget keeps
 * many turns instead of summarizing everything down to two exchanges.
 *
 * Returns the index of the first message to keep verbatim, `0` when the
 * conversation fits the budget entirely (nothing to compact), or `null` when
 * even the most recent turn alone exceeds it (caller decides: compact
 * everything).
 */
export function selectCompactionTail<T extends CompactionCutMessage>(
  messages: T[],
  preserveTokens: number,
  opts?: {
    tailTurns?: number;
    estimateMessageTokensFn?: (m: T) => number;
  },
): number | null {
  if (messages.length === 0) return null;
  const rawEstimate = opts?.estimateMessageTokensFn ?? ((m: T) => estimateMessageTokens(m));
  const memo = new Array<number>(messages.length).fill(-1);
  const estimateAt = (idx: number): number => {
    const hit = memo[idx];
    if (hit >= 0) return hit;
    const val = rawEstimate(messages[idx]);
    memo[idx] = val;
    return val;
  };
  const tailTurns = Math.max(1, opts?.tailTurns ?? DEFAULT_CONTEXT_CONFIG.tailTurns);
  const turns = groupTurns(messages);
  if (turns.length === 0) return null;
  let total = 0;
  let tailStart: number | null = null;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    let size = 0;
    for (let idx = turn.start; idx < turn.end; idx++) size += estimateAt(idx);
    if (total + size <= preserveTokens) {
      total += size;
      tailStart = turn.start;
      continue;
    }
    // This turn does not fit whole. Only split it when the minimum turn
    // guarantee has not been met yet; otherwise the budget boundary is here.
    if (turns.length - 1 - i < tailTurns) {
      const split = splitTurn(messages, turn, preserveTokens - total, estimateAt);
      if (split !== null) tailStart = split;
    }
    break;
  }
  return tailStart;
}

export interface ContextManagementOptions {
  /** Model's total single-turn context window in tokens (Input + Output capacity). */
  contextWindow: number;
  /** Tokens already consumed by the system prompt — measured from the actual string. */
  systemTokens: number;
  /** Max output tokens the model supports in a single completion (max_tokens). */
  maxOutputTokens: number;
  /**
   * Number of trailing user+assistant turns to always keep. Defaults to DEFAULT_TAIL_TURNS (2),
   * preserving the most recent 2 exchanges so the agent has immediate context.
   */
  tailTurns?: number;
  /** Context governance overrides for retention policies. */
  contextConfig?: Partial<ContextConfig>;
  /**
   * Optional per-message token estimator (e.g. a memoized count keyed by
   * message identity). Enables O(1) re-estimation across agent iterations:
   * messages whose content is unchanged are charged the cached count instead
   * of a full BPE pass. Falls back to `estimateTokens` when omitted.
   */
  estimateToken?: (m: HistoryMessage) => number;
}

export interface HistoryMessage {
  role: string;
  content: string;
  createdAt?: Date;
}

export interface TruncatedHistory<T = HistoryMessage> {
  /** Truncated message list (system prompt NOT included — caller prepends it). */
  messages: T[];
  /** Number of messages dropped from the middle. */
  dropped: number;
  /** Estimated token count of the kept messages (NOT including system prompt). */
  keptTokens: number;
}

import type { Tiktoken, TiktokenModel } from "js-tiktoken";
import {
  TOOL_CALL_JSON_RE,
  TOOL_CALL_FENCE_RE,
  XML_TOOL_CALL_RE,
} from "./tool-call-parser";
import { formatCurrentTime, formatMessageTime } from "./message-time";
import { isReadOnlyTool, isWriteTool } from "@/lib/permissions-core";

type TiktokenModule = typeof import("js-tiktoken");
let cachedTiktoken: TiktokenModule | null | undefined;

/**
 * Load `js-tiktoken` lazily on the server / in Vitest only. Keeping it behind
 * a `typeof window` guard lets client bundlers dead-code-eliminate the ~2.5 MB
 * BPE rank tables when client modules import helpers from `context.ts`.
 */
function loadTiktoken(): TiktokenModule | null {
  if (typeof window !== "undefined" && !process.env.VITEST) return null;
  if (cachedTiktoken !== undefined) return cachedTiktoken;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cachedTiktoken = require("js-tiktoken") as TiktokenModule;
  } catch {
    cachedTiktoken = null;
  }
  return cachedTiktoken;
}

const encoderCache = new Map<string, Tiktoken>();

/**
 * The default BPE encoding to use when `estimateTokens()` is called without
 * a model argument, or when a model name does not map to any known encoder
 * (the source's own fallback). Initialization is LAZY: the first call pays
 * the BPE dictionary init cost once per process, then the encoder is cached
 * in `encoderCache` — so the first `estimateTokens()` call of the process
 * may take a moment, but every subsequent call is instant.
 */
const DEFAULT_ENCODING_NAME = "cl100k_base";

function getEncoderForModel(model?: string): Tiktoken | null {
  const tiktoken = loadTiktoken();
  if (!tiktoken) return null;

  const cacheKey = model || DEFAULT_ENCODING_NAME;
  if (encoderCache.has(cacheKey)) {
    return encoderCache.get(cacheKey)!;
  }

  let encoder: Tiktoken;
  try {
    if (model) {
      encoder = tiktoken.encodingForModel(model as TiktokenModel);
    } else {
      encoder = tiktoken.getEncoding(DEFAULT_ENCODING_NAME);
    }
  } catch {
    encoder = tiktoken.getEncoding(DEFAULT_ENCODING_NAME);
  }

  encoderCache.set(cacheKey, encoder);
  return encoder;
}

/**
 * Token estimator powered by js-tiktoken Byte Pair Encoding (BPE).
 * Resolves exact token counts dynamically for standard BPE models.
 */
// Memory bound for the estimate cache (hashed keys, so entries are tiny).
// Sized past typical message counts so a full compaction/truncation pass
// stays fully cached between calls.
const TOKEN_CACHE_MAX = 5000;
const tokenCache = new Map<string, number>();
// js-tiktoken's pure-JS BPE exhibits O(n^2) behavior on long repeated-char
// runs (e.g., minified code, base64, logs). Chunking large strings keeps
// estimation O(n) while keeping normal strings exact single-call BPE.
const TOKEN_CHUNK_THRESHOLD = 1536;
const TOKEN_CHUNK_TARGET = 1024;
const TOKEN_CHUNK_MIN_SPLIT = 512;

function setTokenCache(key: string, value: number): void {
  if (tokenCache.size >= TOKEN_CACHE_MAX) {
    const iter = tokenCache.keys();
    const evictCount = Math.max(1, Math.floor(tokenCache.size * 0.02));
    for (let i = 0; i < evictCount; i++) {
      const k = iter.next().value;
      if (k === undefined) break;
      tokenCache.delete(k);
    }
  }
  tokenCache.set(key, value);
}

function encodeChunkedTokens(encoder: Tiktoken, text: string, model?: string): number {
  if (text.length <= TOKEN_CHUNK_THRESHOLD) {
    return encoder.encode(text).length;
  }
  let total = 0;
  let pos = 0;
  while (pos < text.length) {
    let end = Math.min(text.length, pos + TOKEN_CHUNK_TARGET);
    if (end < text.length) {
      let split = -1;
      for (let i = end - 1; i >= pos + TOKEN_CHUNK_MIN_SPLIT; i--) {
        const ch = text.charCodeAt(i);
        if (ch === 10 || ch === 32 || ch === 9 || ch === 13) {
          split = i + 1;
          break;
        }
      }
      if (split > pos) {
        end = split;
      } else {
        const prev = text.charCodeAt(end - 1);
        if (prev >= 0xd800 && prev <= 0xdbff && end - 1 > pos) {
          end -= 1;
        }
      }
    }
    const chunk = text.slice(pos, end);
    const ck = tokenCacheKey(chunk, model);
    let chunkTokens = tokenCache.get(ck);
    if (chunkTokens === undefined) {
      chunkTokens = encoder.encode(chunk).length;
      setTokenCache(ck, chunkTokens);
    } else {
      tokenCache.delete(ck);
      tokenCache.set(ck, chunkTokens);
    }
    total += chunkTokens;
    pos = end;
  }
  return total;
}

/**
 * Cache key without retaining the text itself: two independent 32-bit hashes
 * plus length. Keying on the raw string kept every large tool output alive in
 * the cache map; hashing bounds key size to ~30 bytes with negligible
 * collision risk.
 */
function tokenCacheKey(text: string, model?: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 5381;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = (Math.imul(h2, 33) ^ code) | 0;
  }
  return `${model ?? ""}:${text.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

export function estimateTokens(text: string, model?: string): number {
  if (!text) return 0;
  const cacheKey = tokenCacheKey(text, model);
  const cached = tokenCache.get(cacheKey);
  if (cached !== undefined) {
    // Refresh recency: the cache evicts in insertion order, so a repeated
    // hot string (system prompt, tool schemas, recurring tool outputs)
    // must be re-inserted at the tail or it gets evicted by novel strings.
    tokenCache.delete(cacheKey);
    tokenCache.set(cacheKey, cached);
    return cached;
  }

  let count = 0;
  try {
    const encoder = getEncoderForModel(model);
    count = encoder ? encodeChunkedTokens(encoder, text, model) : Math.ceil(text.length / 4);
  } catch {
    const tiktoken = loadTiktoken();
    const encoder = tiktoken?.getEncoding("cl100k_base");
    count = encoder ? encodeChunkedTokens(encoder, text, "cl100k_base") : Math.ceil(text.length / 4);
  }

  setTokenCache(cacheKey, count);
  return count;
}

export interface PrunableMessage {
  role: string;
  content: string;
  /** If role === "tool", the ID that links back to the assistant tool_call. */
  toolCallId?: string;
}

export interface PruneResult<T extends PrunableMessage> {
  /** History with old tool outputs replaced (same array length as input). */
  messages: T[];
  /** Estimated tokens freed by pruning. */
  tokensFreed: number;
}

/**
 * Stage 1 — Prune old tool outputs.
 *
 * Walks backward through history tracking cumulative token count.
 * Tool outputs inside the configured protection window (a percentage of the
 * model's context window) are kept untouched. Older tool outputs beyond that
 * window have their content replaced with TOOL_OUTPUT_CLEARED, while tool call
 * metadata (name/args on the preceding assistant turn) is preserved unchanged.
 *
 * This is a NON-DESTRUCTIVE in-memory transform — it returns new message
 * objects with content strings replaced. It does NOT delete messages from
 * storage. Only the representation sent to the model is pruned.
 *
 * Matches OpenCode: packages/opencode/src/session/compaction.ts (40k on a 200k
 * window = the 20% default here).
 */
export function pruneOldToolOutputs<T extends PrunableMessage>(
  history: T[],
  config?: Partial<ContextConfig & { contextWindow?: number }> & {
    /** @internal Forces an absolute window (compaction pre-pruning), ignoring the percentage. */
    protectTokensOverride?: number;
  },
  estimateToken?: (m: T) => number,
): PruneResult<T> {
  if (history.length === 0) return { messages: history, tokensFreed: 0 };

  const tokenFor = (m: T): number => (estimateToken ? estimateToken(m) : estimateTokens(m.content));

  // Protection derives from the model window when known; for unknown-window
  // models it derives from the history itself (same configured percentage of
  // the total history tokens), so no absolute fallback number is involved.
  let pruneProtectTokens = config?.protectTokensOverride;
  if (pruneProtectTokens === undefined) {
    const fromWindow = resolvePruneProtectTokens(config?.contextWindow, config);
    if (fromWindow > 0) {
      pruneProtectTokens = fromWindow;
    } else {
      const cfg = { ...DEFAULT_CONTEXT_CONFIG, ...config };
      const totalTokens = history.reduce((sum, m) => sum + tokenFor(m), 0);
      pruneProtectTokens = percentOfWindow(cfg.pruneProtectPercent, totalTokens);
    }
  }

  // Walk backward, accumulating tokens, to identify the protection window.
  // Messages within the last pruneProtectTokens are protected.
  let cumulativeTokens = 0;
  const protectedIndices = new Set<number>();
  const measuredTokens = new Array<number>(history.length).fill(-1);

  for (let i = history.length - 1; i >= 0; i--) {
    if (cumulativeTokens <= pruneProtectTokens) {
      const tokens = tokenFor(history[i]);
      measuredTokens[i] = tokens;
      cumulativeTokens += tokens;
      if (cumulativeTokens <= pruneProtectTokens) {
        protectedIndices.add(i);
      }
    } else if (history[i].role !== "tool") {
      // Outside protect window and not prunable: no need to tokenize again.
      continue;
    }
  }

  // The newest tool output is the agent's current working result — it is
  // never pruned, even when it alone exceeds the protection window.
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === "tool") {
      protectedIndices.add(i);
      break;
    }
  }

  // Every tool output in the CURRENT user turn is the in-flight working
  // set: clearing it mid-turn makes the model re-read/re-search files it
  // already examined instead of advancing. Only completed turns prune;
  // true overflow is compaction's job (Stage 2 summarizes completed turns).
  let currentTurnStart = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === "user" && !isCompactionMarker(history[i].content)) {
      currentTurnStart = i;
      break;
    }
  }
  if (currentTurnStart >= 0) {
    for (let i = currentTurnStart + 1; i < history.length; i++) {
      if (history[i].role === "tool") protectedIndices.add(i);
    }
  }

  const clearedTokens = estimateTokens(TOOL_OUTPUT_CLEARED);
  let tokensFreed = 0;
  const result: T[] = history.map((msg, i) => {
    // Only clear tool role messages that are outside the protect window
    // and whose content hasn't already been cleared.
    if (
      msg.role === "tool" &&
      !protectedIndices.has(i) &&
      msg.content !== TOOL_OUTPUT_CLEARED &&
      msg.content.trim().length > 0
    ) {
      const msgTokens = measuredTokens[i] >= 0 ? measuredTokens[i] : tokenFor(msg);
      const freed = msgTokens - clearedTokens;
      if (freed > 0) tokensFreed += freed;
      return { ...msg, content: TOOL_OUTPUT_CLEARED } as T;
    }
    return msg;
  });

  return { messages: result, tokensFreed };
}

/**
 * Truncate conversation history to fit within the model's context window.
 *
 * Algorithm (OpenCode-compatible):
 *   1. budget = usable input budget (window minus output cap and compaction buffer)
 *   2. Identify turns (user+assistant pairs). Preserve the last `tailTurns` turns.
 *   3. Always keep the first user message (task anchor).
 *   4. Drop middle messages oldest-first until the kept set fits the budget.
 *   5. If still over budget, shrink the tail from the front.
 *   6. Last resort: keep only the last message.
 *
 * When messages are dropped, inserts a summary as role="user" (NOT "system")
 * to be compatible with ALL providers (OpenAI, Anthropic, Gemini all reject
 * mid-conversation system messages).
 */
export function truncateHistory<T extends HistoryMessage>(
  messages: T[],
  systemPrompt: string,
  options: Partial<ContextManagementOptions> & { contextWindow?: number },
): TruncatedHistory<T> {
  if (messages.length === 0) {
    return { messages: [], dropped: 0, keptTokens: 0 };
  }

  // If contextWindow is unknown (not provided by provider), don't truncate
  // This matches OpenCode's approach - no magic fallback numbers
  const contextWindow = options.contextWindow;
  if (!contextWindow || contextWindow <= 0) {
    return {
      messages: [...messages],
      dropped: 0,
      keptTokens: messages.reduce(
        (sum, m) => sum + (options.estimateToken ? options.estimateToken(m) : estimateTokens(m.content)),
        0,
      ),
    };
  }

  const cfg = { ...DEFAULT_CONTEXT_CONFIG, ...options.contextConfig };

  const systemTokens = options.systemTokens ?? estimateTokens(systemPrompt);
  const usableBudget = Math.max(
    0,
    resolveUsableInputTokens(contextWindow, options.maxOutputTokens, options.contextConfig) - systemTokens,
  );

  // OpenCode: preserve tailTurns (default 2) of user+assistant pairs
  const tailTurns = Math.max(1, options.tailTurns ?? cfg.tailTurns);
  
  // Find turn boundaries (user -> assistant pairs)
  const turnBoundaries: Array<{ start: number; end: number }> = [];
  let i = 0;
  while (i < messages.length) {
    if (messages[i].role === "user") {
      const start = i;
      i++;
      // Find the matching assistant response
      while (i < messages.length && messages[i].role !== "user") {
        i++;
      }
      turnBoundaries.push({ start, end: i });
    } else {
      i++;
    }
  }

  // Determine which turns to preserve (last N turns)
  const preservedTurnIndices = new Set<number>();
  const tailStartIdx = Math.max(0, turnBoundaries.length - tailTurns);
  for (let t = tailStartIdx; t < turnBoundaries.length; t++) {
    const turn = turnBoundaries[t];
    for (let idx = turn.start; idx < turn.end; idx++) {
      preservedTurnIndices.add(idx);
    }
  }

  // Always keep first user message (task anchor)
  let firstUserIdx = -1;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === "user") {
      firstUserIdx = i;
      break;
    }
  }
  if (firstUserIdx === -1) firstUserIdx = 0;
  preservedTurnIndices.add(firstUserIdx);

  // Always keep compaction summary markers — dropping them would discard the
  // compacted history they encode (the only lossless trace of older turns).
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === "user" && isCompactionMarker(messages[i].content)) {
      preservedTurnIndices.add(i);
    }
  }

  // Build kept indices — start with ALL messages, then drop from middle
  const keptIdx = new Set<number>(Array.from({ length: messages.length }, (_, i) => i));

  const tokenFor = (idx: number): number =>
    options.estimateToken ? options.estimateToken(messages[idx]) : estimateTokens(messages[idx].content);
  let currentTokens = 0;
  for (const idx of keptIdx) currentTokens += tokenFor(idx);

  // Middle indices (candidates for dropping), oldest first — exclude preserved.
  // Group assistant+tool sequences so tool call/result pairs are dropped together
  // to avoid orphaned tool messages that providers reject.
  const middleChunks: Array<number[]> = [];
  {
    let i = firstUserIdx + 1;
    while (i < messages.length) {
      if (preservedTurnIndices.has(i)) { i++; continue; }
      // Start a new chunk at this non-preserved index
      const chunk: number[] = [i];
      i++;
      // Consume consecutive non-preserved tool messages that follow an assistant
      // message (these are tool results belonging to the same tool-call batch)
      while (i < messages.length && !preservedTurnIndices.has(i) &&
        (messages[i].role === "tool" || messages[i].role === "assistant")) {
        chunk.push(i);
        i++;
      }
      middleChunks.push(chunk);
    }
  }

  let dropped = 0;
  const dropUntil = (target: number): void => {
    for (const chunk of middleChunks) {
      if (currentTokens <= target) break;
      for (const idx of chunk) {
        if (currentTokens <= target) break;
        if (keptIdx.delete(idx)) {
          currentTokens -= tokenFor(idx);
          dropped++;
        }
      }
    }
    // If still over target, drop from front of tail (never the first user
    // message). Drop whole assistant+tool groups so tool call/result pairs
    // are never split (orphaned results are skipped by builders, but the
    // call they answered must not survive without them either).
    if (currentTokens > target && tailStartIdx < turnBoundaries.length) {
      for (let t = tailStartIdx; t < turnBoundaries.length && currentTokens > target; t++) {
        const turn = turnBoundaries[t];
        let idx = turn.start;
        while (idx < turn.end && currentTokens > target) {
          if (idx === firstUserIdx) { idx++; continue; }
          const group: number[] = [idx];
          let j = idx + 1;
          while (j < turn.end && messages[j].role === "tool") {
            group.push(j);
            j++;
          }
          for (const gi of group) {
            if (gi === firstUserIdx) continue;
            if (keptIdx.delete(gi)) {
              currentTokens -= tokenFor(gi);
              dropped++;
            }
          }
          idx = j;
        }
      }
    }
  };
  dropUntil(usableBudget);
  // A fallback summary will be spliced into the kept set below — reserve its
  // share (≈30% of usable) up front so kept + summary still fits the budget.
  if (dropped > 0) {
    dropUntil(Math.max(0, usableBudget - Math.floor(usableBudget * 0.3)));
  }

  // Last resort: keep the task anchor + the last message.
  // The function's contract is "Always keep the first user message (task
  // anchor)" — without it the agent loses the original goal of the
  // conversation. Previously this block did keptIdx.clear() and then only
  // re-added messages.length - 1, silently dropping the anchor.
  if (currentTokens > usableBudget && messages.length > 1) {
    keptIdx.clear();
    keptIdx.add(firstUserIdx);
    if (firstUserIdx !== messages.length - 1) {
      keptIdx.add(messages.length - 1);
    }
    dropped = messages.length - keptIdx.size;
  }

  // Build output in original order — return original message objects to preserve all fields
  const orderedIdx = Array.from(keptIdx).sort((a, b) => a - b);
  const out: T[] = orderedIdx.map((idx) => messages[idx]);

  // Inject summary as role="user" — NOT "system".
  if (dropped > 0) {
    const droppedIndices = Array.from(keptIdx).length < messages.length
      ? Array.from({ length: messages.length }, (_, i) => i).filter((i) => !keptIdx.has(i))
      : [];
    const droppedMsgs = droppedIndices.map((idx) => messages[idx]);
    const summary = buildStructuredSummary(
      droppedMsgs,
      "[Previous conversation — compacted]",
      // ~3 chars/token (code-heavy text) so the char cap bounds the token size.
      usableBudget > 0 ? Math.floor(usableBudget * 3 * 0.3) : undefined,
    );
    if (summary) {
      const summaryMsg: T = { role: "user", content: summary, createdAt: new Date() } as T;
      const firstUserOutIdx = out.findIndex((m) => m.role === "user");
      if (firstUserOutIdx >= 0 && firstUserOutIdx < out.length - 1) {
        out.splice(firstUserOutIdx + 1, 0, summaryMsg);
      } else if (firstUserOutIdx === out.length - 1) {
        out.push(summaryMsg);
      } else {
        out.unshift(summaryMsg);
      }
    }
  }

  const keptTokens = out.reduce(
    (sum, m) => sum + (options.estimateToken ? options.estimateToken(m) : estimateTokens(m.content)),
    0,
  );
  return { messages: out, dropped, keptTokens };
}

const PATH_FIELD_RE =
  /"(?:path|filepath|file|destination|target|src|source)"\s*:\s*"([^"]+)"/g;

const COMMAND_FIELD_RE = /"(?:command|cmd)"\s*:\s*"([^"]+)"/;

interface ExtractedToolCall {
  tool: string;
  argsText: string;
  args: Record<string, unknown> | null;
}

const TRANSCRIPT_DROPPED_ARG_KEYS = new Set(["content", "newContent", "oldContent", "text"]);

/**
 * Renders stored native tool calls into the `{"tool":…,"args":…}` shape the
 * fallback extractor understands, so compaction summaries keep commands,
 * paths, and artifact locations. Handles both in-memory arrays and the JSON
 * string persisted on DB rows. Content-sized args are dropped (they bloat the
 * transcript; the surrounding prose carries the substance); the result's
 * canonical `path` replaces the model-supplied relative one.
 */
export function formatToolCallsForTranscript(toolCalls: unknown): string {
  let list: Array<Record<string, unknown>> | null = null;
  if (Array.isArray(toolCalls)) {
    list = toolCalls as Array<Record<string, unknown>>;
  } else if (typeof toolCalls === "string" && toolCalls.trim()) {
    try {
      const parsed = JSON.parse(toolCalls) as unknown;
      if (Array.isArray(parsed)) list = parsed as Array<Record<string, unknown>>;
    } catch {
      return "";
    }
  }
  if (!list) return "";
  let out = "";
  for (const tc of list) {
    if (!tc || typeof tc !== "object") continue;
    const name = typeof tc.name === "string" ? tc.name : typeof tc.tool === "string" ? tc.tool : "";
    if (!name) continue;
    let args: Record<string, unknown> = {};
    const rawArgs = tc.args;
    if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
      args = { ...(rawArgs as Record<string, unknown>) };
    } else if (typeof rawArgs === "string" && rawArgs.trim()) {
      try {
        const p = JSON.parse(rawArgs) as unknown;
        if (p && typeof p === "object" && !Array.isArray(p)) args = p as Record<string, unknown>;
      } catch {
        /* keep {} */
      }
    }
    for (const k of Object.keys(args)) {
      if (TRANSCRIPT_DROPPED_ARG_KEYS.has(k)) delete args[k];
    }
    const result = tc.result;
    if (result && typeof result === "object" && !Array.isArray(result)) {
      const rp = (result as Record<string, unknown>).path;
      if (typeof rp === "string" && rp) args.path = rp;
    }
    out += `\n{"tool":${JSON.stringify(name)},"args":${JSON.stringify(args)}}`;
  }
  return out;
}

function extractToolCalls(content: string): ExtractedToolCall[] {
  const out: ExtractedToolCall[] = [];
  const re = new RegExp(TOOL_CALL_JSON_RE.source, "gi");
  for (const m of content.matchAll(re)) {
    const tool = m[1];
    const argsText = m[2];
    let args: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(argsText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>;
      }
    } catch { args = null; }
    out.push({ tool, argsText, args });
  }
  return out;
}

function pathFromToolCall(tc: ExtractedToolCall): string | null {
  if (tc.args) {
    const candidates = [tc.args.path, tc.args.filepath, tc.args.file, tc.args.destination, tc.args.target, tc.args.src, tc.args.source];
    for (const v of candidates) {
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  }
  PATH_FIELD_RE.lastIndex = 0;
  const m = PATH_FIELD_RE.exec(tc.argsText);
  if (m && m[1]) return m[1];
  return null;
}

function commandFromToolCall(tc: ExtractedToolCall): string | null {
  if (tc.args) {
    const v = tc.args.command ?? tc.args.cmd;
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  const m = tc.argsText.match(COMMAND_FIELD_RE);
  if (m && m[1]) return m[1];
  return null;
}

function stripToolCallArtifacts(content: string): string {
  return content
    .replace(new RegExp(TOOL_CALL_FENCE_RE.source, "gi"), "")
    .replace(new RegExp(XML_TOOL_CALL_RE.source, "gi"), "")
    .replace(new RegExp(TOOL_CALL_JSON_RE.source, "gi"), "")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeGoal(content: string, maxLen = Math.max(1, Math.floor(content.length / 2))): string {
  const clean = content
    .replace(/--- FILE CONTENT START ---[\s\S]*?--- FILE CONTENT END ---/g, "")
    .replace(/\[File:\s*[^\]]+\][\s\S]*?(?=\n\n|\n[A-Z]|$)/g, "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return content.slice(0, maxLen).trim();
  return clean.slice(0, maxLen).trim();
}

/** System-role prompt for every compaction summary call (main + subagent, all providers). */
export const COMPACTION_SYSTEM_PROMPT =
  "You are a context-compression assistant. Produce structured summaries.";

/**
 * Structured summary template for the compaction call. Aligned with opencode's
 * compaction template (packages/core/src/session/compaction.ts): continuation-
 * oriented sections the agent actually needs to resume work — a chronological
 * timeline, what's done, what's active, what's blocked, what to do next, which
 * files matter.
 *
 * The Timeline section is what makes long-horizon history usable: without
 * absolute timestamps a fresh agent cannot tell a five-second-old command from
 * a five-hour-old one, which is exactly how "what did I already try" gets lost.
 */
export const COMPACTION_SUMMARY_TEMPLATE = `Output exactly the Markdown structure shown below and keep the section order unchanged. Do not add or remove sections.

## Objective
- [one or two brief sentences describing what the user is trying to accomplish]

## Timeline
- [YYYY-MM-DD HH:MM — what happened: user request, decision, command run, file changed, result. Oldest first. Copy timestamps from the transcript; "(none)" if unknown]

## Important Details
- [constraints, preferences, decisions and why, key facts/assumptions, exact context needed to continue; "(none)" if none]

## Work State
### Completed
- [finished work, verified facts, or changes made; "(none)" if none]

### Active
- [current work, partial changes, or investigation state; "(none)" if none]

### Blocked
- [blockers, failing commands, or unknowns; "(none)" if none]

## Next Steps
1. [immediate concrete action, or "(none)"]
2. [next action if known, or delete the line]

## Relevant Files
- [file or directory path: why it matters and what changed; "(none)" if none]

Rules:
- Keep every section, even when empty.
- Use terse bullets, not prose paragraphs.
- Preserve exact file paths, symbols, commands, error strings, URLs, and identifiers when known.
- Keep still-relevant commands, error text, and code snippets verbatim instead of paraphrasing them.
- Never invent timestamps; copy them from the transcript.
- Do not mention the summary process or that context was compacted.`;

/**
 * Build the compaction prompt shared by auto-compact and `/compact`.
 *
 * When a previous summary exists, the prompt anchors on it — opencode's
 * incremental model: "update the anchored summary, keep still-true details,
 * drop stale ones" — so each compaction only folds in the delta since the
 * last one instead of re-summarizing the full history from scratch.
 *
 * `instructions` is free-form focus text from a manual `/compact <text>`; it is
 * appended as retention priorities, never used to drop template sections.
 */
export function buildCompactionPrompt(input: {
  transcript: string;
  /** Inline text of the most recent prior `<context_summary>` marker, if any. */
  previousSummary?: string;
  /** Manual `/compact` focus, e.g. "keep the failing test output and the migration". */
  instructions?: string;
  /** Clock anchor for relative dates in the transcript. */
  now?: Date;
}): string {
  const preamble = input.previousSummary
    ? `You are a context-compression assistant for an AI coding IDE.
Update the anchored summary below using the conversation history.
Preserve still-true details, remove stale details, and merge in the new facts.
<previous-summary>
${input.previousSummary}
</previous-summary>`
    : "You are a context-compression assistant for an AI coding IDE. Create a new anchored summary from the conversation history.";
  const focus = input.instructions?.trim()
    ? `\nRetention priorities for this compaction (highest priority after the template):\n${input.instructions.trim()}\n`
    : "";
  return `${preamble}

Current local time: ${formatCurrentTime(input.now)}
${focus}
${COMPACTION_SUMMARY_TEMPLATE}

The following is the conversation history:

${input.transcript}`;
}

/**
 * Build a local structured summary of a set of messages.
 * Used as fallback when the model-based compact call fails.
 * No model call — pure regex/JSON extraction.
 * Sections match the OpenCode compaction template (see
 * {@link COMPACTION_SUMMARY_TEMPLATE}): Objective, Timeline, Important
 * Details, Work State (Completed / Active / Blocked), Next Steps, Relevant
 * Files.
 */
function buildStructuredSummary(msgs: HistoryMessage[], header: string, maxChars?: number): string {
  if (msgs.length === 0) return "";

  // Every detail/extraction bound below derives from the summary budget and
  // the message count — no absolute caps. Without an explicit budget the
  // summary may use at most half the characters it replaces, but never less
  // than its own section scaffolding (a tiny history's summary is mostly
  // headings; truncating below that would mangle the structure).
  const totalChars = msgs.reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
  const scaffoldChars = [
    header,
    "## Objective\n- (none)",
    "## Timeline\n- (none)",
    "## Important Details\n- (none)",
    "## Work State\n### Completed\n- (none)\n\n### Active\n- (none)\n\n### Blocked\n- (none)",
    "## Next Steps\n1. (none)",
    "## Relevant Files\n- (none)",
  ].join("\n\n").length;
  // Explicit budgets always apply. Without one, the half-input cap only
  // binds once the input is large enough that scaffolding is a small share —
  // tiny histories keep their full structured summary untruncated.
  const explicitCap =
    typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0
      ? Math.floor(maxChars)
      : null;
  const requestedCap =
    explicitCap !== null
      ? explicitCap
      : totalChars > scaffoldChars * 4
        ? Math.max(1, Math.floor(totalChars * 0.5))
        : Number.POSITIVE_INFINITY;
  const cap = Math.max(requestedCap, scaffoldChars);
  // Per-item snippet budgets scale sublinearly with the effective budget.
  const itemCapBase = Math.min(cap, Math.max(totalChars, scaffoldChars));
  const itemCap = Math.max(1, Math.ceil(Math.sqrt(itemCapBase) * 2));
  const goalCap = Math.max(itemCap, Math.floor(itemCapBase * 0.25));
  const listCap = Math.max(1, msgs.length);
  const tailCap = Math.max(1, Math.ceil(msgs.length / 2));

  const filesRead = new Set<string>();
  const filesModified = new Set<string>();
  const commandsRun: string[] = [];
  const errors: string[] = [];
  const decisions: string[] = [];
  const timeline: string[] = [];
  let originalRequest = "";
  let lastAssistantText = "";

  for (const m of msgs) {
    const stamp = formatMessageTime(m.createdAt);
    if (m.role === "user" && m.content.trim() && !originalRequest) {
      originalRequest = sanitizeGoal(m.content, goalCap);
    }
    if (m.role === "user" && m.content.trim() && stamp && !isCompactionMarker(m.content)) {
      timeline.push(`${stamp} — user: ${sanitizeGoal(m.content, itemCap)}`);
    }
    if (m.role === "assistant") {
      const calls = extractToolCalls(m.content);
      for (const c of calls) {
        if (c.tool === "run_command") {
          const cmd = commandFromToolCall(c);
          if (cmd) {
            commandsRun.push(cmd.slice(0, itemCap));
            if (stamp) timeline.push(`${stamp} — run_command: ${cmd.slice(0, itemCap)}`);
          }
        } else if (isWriteTool(c.tool)) {
          const p = pathFromToolCall(c);
          if (p) {
            filesModified.add(p);
            if (stamp) timeline.push(`${stamp} — ${c.tool}: ${p}`);
          }
        } else if (isReadOnlyTool(c.tool)) {
          const p = pathFromToolCall(c);
          if (p) filesRead.add(p);
        }
      }
      const narration = stripToolCallArtifacts(m.content);
      if (narration) {
        const sentenceEnd = narration.search(/[.!?]\s/);
        const snippet = sentenceEnd > 0
          ? narration.slice(0, Math.min(sentenceEnd + 1, itemCap))
          : narration.slice(0, itemCap);
        if (snippet.length > itemCap * 0.1) decisions.push(snippet.trim());
        lastAssistantText = narration.slice(0, Math.floor(itemCap * 1.5));
      }
    }
    if (m.role === "tool") {
      const lower = m.content.toLowerCase();
      if (lower.includes("failed") || lower.includes("denied") || lower.includes("error") || lower.includes("exception")) {
        const snippet = m.content.trim().slice(0, itemCap);
        if (snippet) errors.push(snippet);
      }
    }
  }

  // Deduplicate: remove modified files from the read-only set.
  const pureReadFiles = Array.from(filesRead).filter((f) => !filesModified.has(f));

  const relevant: string[] = [];
  for (const f of pureReadFiles.slice(0, listCap)) relevant.push(`- \`${f}\` (read)`);
  for (const f of Array.from(filesModified).slice(0, listCap)) relevant.push(`- \`${f}\` (modified)`);
  const relevantText = relevant.length > 0 ? relevant.join("\n") : "- (none)";

  const completed: string[] = [];
  for (const f of Array.from(filesModified).slice(0, listCap)) completed.push(`${f} modified`);
  for (const c of Array.from(new Set(commandsRun)).slice(0, listCap)) completed.push(String(c));
  const completedText = completed.length > 0 ? completed.map((c) => `- ${c}`).join("\n") : "- (none)";

  const activeText = lastAssistantText ? lastAssistantText.slice(0, Math.floor(itemCap * 1.5)) : "(none)";
  const blockedText =
    errors.length > 0 ? errors.slice(-tailCap).map((e) => `- ${e}`).join("\n") : "- (none)";

  const lines: string[] = [header];
  if (originalRequest) lines.push(`## Objective\n- ${originalRequest}`);
  const timelineText = timeline.length > 0 ? timeline.slice(-tailCap).map((t) => `- ${t}`).join("\n") : "- (none)";
  lines.push(`## Timeline\n${timelineText}`);
  const keyDetails = decisions.slice(-Math.max(1, Math.floor(msgs.length / 4))).filter(Boolean);
  lines.push(
    `## Important Details\n${keyDetails.length > 0 ? keyDetails.map((d) => `- ${d}`).join("\n") : "- (none)"}`,
  );
  lines.push(
    `## Work State\n### Completed\n${completedText}\n\n### Active\n- ${activeText}\n\n### Blocked\n${blockedText}`,
  );
  lines.push(`## Next Steps\n1. ${activeText === "(none)" ? "(none)" : activeText.slice(0, itemCap)}`);
  lines.push(`## Relevant Files\n${relevantText}`);

  let out = lines.join("\n\n");
  if (out.length > cap) {
    const marker = "\n\n…[summary middle truncated to fit the context budget]\n\n";
    const bodyCap = Math.max(1, cap - marker.length);
    const headChars = Math.floor(bodyCap * 0.7);
    const tailChars = Math.max(0, bodyCap - headChars);
    out =
      out.slice(0, headChars) +
      marker +
      (tailChars > 0 ? out.slice(-tailChars) : "");
  }
  return out;
}

/**
 * Compact an entire conversation into a single structured summary string.
 *
 * Used as fallback by `/compact` and auto-compact when the AI model call fails.
 * Returns an empty string if `messages` is empty.
 */
export function compactConversation(messages: HistoryMessage[], maxChars?: number): string {
  return buildStructuredSummary(messages, "[Conversation summary — full history compacted]", maxChars);
}

export type CompactionVia = "command" | "auto" | "overflow";
export type CompactionPhase = "pruning" | "summarizing";

/**
 * Identity of a summarized prefix: a held (precomputed) summary is reused
 * only when it still covers the same head of history — boundary ids, cut
 * index, dropped count, and a hash of the dropped ids (interior edits with
 * stable ids must not collide).
 */
export function compactionPrefixKey(
  window: Array<{ id: string }>,
  cutIndex: number,
): string {
  let hash = 5381;
  const mix = (s: string): void => {
    for (let i = 0; i < s.length; i++) hash = (Math.imul(hash, 33) ^ s.charCodeAt(i)) | 0;
  };
  const droppedIds = window.slice(0, cutIndex).map((m) => m.id);
  for (const id of droppedIds) mix(id);
  return `${cutIndex}:${window[0]?.id ?? ""}:${window[cutIndex - 1]?.id ?? ""}:${window[cutIndex]?.id ?? ""}:${droppedIds.length}:${(hash >>> 0).toString(36)}`;
}

export interface CompactionCutPlan<T> {
  cutIndex: number;
  tailStart: number | null;
  droppedMsgs: T[];
  previousSummary?: string;
  /** Non-marker window tokens (dropped + tail) — one accounting definition. */
  tokensBefore: number;
}

/**
 * Shared compaction planning for auto-compact, manual `/compact`, and
 * `planCompaction`: preserved-tail selection over a window whose marker rows
 * stay in place for sizing (only `droppedMsgs` filters them). Callers decide
 * null-ness (dropped < 2 ⇒ nothing to compact).
 */
export function planCompactionCut<T extends CompactionCutMessage>(
  window: T[],
  preserveTokens: number,
  opts: {
    tailTurns: number;
    estimate: (m: T) => number;
  },
): CompactionCutPlan<T> {
  const tailStart = selectCompactionTail(window, preserveTokens, {
    tailTurns: opts.tailTurns,
    estimateMessageTokensFn: opts.estimate,
  });
  let cutIndex = tailStart ?? 0;
  if (cutIndex <= 0) {
    let lastTurnStart = -1;
    for (let i = 0; i < window.length; i++) {
      if (window[i].role === "user" && !isCompactionMarker(window[i].content)) {
        lastTurnStart = i;
      }
    }
    if (lastTurnStart > 0) {
      cutIndex = lastTurnStart;
    }
  }
  const droppedMsgs = window.slice(0, cutIndex).filter((m) => !isCompactionMarker(m.content));
  // Incremental anchor: the latest marker in the window (post-window there is
  // at most one; in a raw window take the most recent).
  let previousSummary: string | undefined;
  for (let i = window.length - 1; i >= 0; i--) {
    if (window[i].role === "user" && isCompactionMarker(window[i].content)) {
      const text = extractCompactionSummary(window[i].content);
      if (text) {
        previousSummary = text;
        break;
      }
    }
  }
  const tokensBefore = window
    .filter((m) => !isCompactionMarker(m.content))
    .reduce((s, m) => s + opts.estimate(m), 0);
  return { cutIndex, tailStart, droppedMsgs, previousSummary, tokensBefore };
}

export interface FitCompactionPromptOptions {
  messages: HistoryMessage[];
  previousSummary?: string;
  maxPromptTokens?: number;
  model?: string;
  buildPrompt?: (transcript: string) => string;
  scrubPrompt?: (prompt: string) => string;
}

export interface FittedCompactionPrompt {
  prompt: string;
  transcript: string;
  includedMessages: number;
  totalMessages: number;
  estimatedTokens: number;
  truncatedForBudget: boolean;
}

/** Fraction of the compaction prompt budget reserved for the summary output. */
const SUMMARY_RESERVE_RATIO = 0.25;

/** Cap one message's content for the compaction transcript (level 0 policy). */
function capCompactionMessageContent(msg: HistoryMessage, perMsgCharCap: number): string {
  const content = msg.content ?? "";
  if (msg.role === "tool") {
    const toolCap = Math.max(1, Math.floor(perMsgCharCap * 0.6));
    if (content.length > toolCap) {
      return content.slice(0, toolCap) + `\n…[tool output truncated to ${toolCap} chars for compaction]`;
    }
    return content;
  }
  if (msg.role === "user") {
    const isSynthetic =
      content.includes("[File:") ||
      content.includes("--- FILE CONTENT START ---") ||
      (content.includes("@") && content.length > perMsgCharCap);
    const synthCap = Math.max(1, Math.floor(perMsgCharCap * 0.6));
    if (isSynthetic && content.length > synthCap) {
      return content.slice(0, synthCap) + `\n…[synthetic text truncated to ${synthCap} chars for compaction]`;
    }
  }
  if (content.length > perMsgCharCap) {
    return content.slice(0, perMsgCharCap) + "\n…[message truncated for compaction]";
  }
  return content;
}

/** Keep both ends of a long value: the setup and the newest detail survive. */
function clipTranscriptText(value: string, max: number): string {
  if (value.length <= max) return value;
  const head = Math.floor(max * 0.6);
  const tail = Math.max(0, max - head);
  return `${value.slice(0, head)}\n…[${value.length - max} chars omitted]…\n${value.slice(-tail)}`;
}

/** Group messages into exchanges: a user message and everything after it. */
function groupCompactionExchanges(messages: HistoryMessage[]): number[][] {
  const groups: number[][] = [];
  for (let i = 0; i < messages.length; i++) {
    if (groups.length === 0 || messages[i].role === "user") groups.push([i]);
    else groups[groups.length - 1].push(i);
  }
  return groups;
}

/**
 * One exchange rendered at an opencode-style shortening level:
 * 0 whole · 1 tool outputs clipped · 2 outputs removed + assistant text clipped ·
 * 3 user text only · 4 omitted.
 */
function renderCompactionExchange(
  messages: HistoryMessage[],
  indices: number[],
  level: number,
  perMsgCharCap: number,
  clipChars: number,
): string {
  if (level >= 4) return "";
  const lines: string[] = [];
  const label = (msg: HistoryMessage): string => {
    const stamp = formatMessageTime(msg.createdAt);
    return `[${msg.role.toUpperCase()}${stamp ? ` ${stamp}` : ""}]`;
  };
  for (const idx of indices) {
    const msg = messages[idx];
    const content = msg.content ?? "";
    if (level >= 3) {
      if (msg.role !== "user") continue;
      lines.push(`${label(msg)}: ${clipTranscriptText(content, clipChars)}`);
      continue;
    }
    if (msg.role === "tool") {
      // Level 1 clips tool outputs to clipChars (both ends); level ≥2 omits.
      const toolBody =
        level >= 2
          ? "(tool output omitted)"
          : level === 1
            ? clipTranscriptText(capCompactionMessageContent(msg, perMsgCharCap), clipChars)
            : capCompactionMessageContent(msg, perMsgCharCap);
      lines.push(`${label(msg)}: ${toolBody}`);
      continue;
    }
    const capped = capCompactionMessageContent(msg, perMsgCharCap);
    const body =
      level >= 2 && msg.role === "assistant"
        ? clipTranscriptText(capped, clipChars)
        : capped;
    lines.push(`${label(msg)}: ${body}`);
  }
  return lines.join("\n");
}

/**
 * Fit the compaction prompt and transcript cleanly inside `maxPromptTokens`
 * (reserving completion headroom for the summary itself).
 * Preserves the task anchor and packs remaining messages newest-first so local
 * small-context models never skip LLM summarization due to hardcoded cliffs.
 */
export function fitCompactionPrompt(
  opts: FitCompactionPromptOptions,
): FittedCompactionPrompt {
  const { messages, previousSummary, maxPromptTokens, model } = opts;
  const applyScrub = (s: string): string => (opts.scrubPrompt ? opts.scrubPrompt(s) : s);
  const build =
    opts.buildPrompt ??
    ((transcript: string) => buildCompactionPrompt({ transcript, previousSummary }));

  if (messages.length === 0) {
    const emptyPrompt = applyScrub(build(""));
    return {
      prompt: emptyPrompt,
      transcript: "",
      includedMessages: 0,
      totalMessages: 0,
      estimatedTokens: estimateTokens(emptyPrompt, model),
      truncatedForBudget: false,
    };
  }

  const hasBudget = typeof maxPromptTokens === "number" && Number.isFinite(maxPromptTokens) && maxPromptTokens > 0;
  const summaryReserve = hasBudget ? Math.max(1, Math.floor(maxPromptTokens! * SUMMARY_RESERVE_RATIO)) : 0;
  const overheadPrompt = applyScrub(build(""));
  const overheadTokens = estimateTokens(overheadPrompt, model);
  // Without a budget the transcript may use the whole input — the budget is
  // the history itself, so nothing is dropped for an arbitrary constant.
  const totalInputTokens = hasBudget
    ? 0
    : messages.reduce((sum, m) => sum + estimateTokens(m.content ?? "", model) + 4, 0);
  const separatorSlack = hasBudget ? Math.max(1, Math.floor(maxPromptTokens! * 0.01)) : 0;
  const transcriptBudget = hasBudget
    ? Math.max(
        Math.max(1, Math.floor(maxPromptTokens! * 0.05)),
        maxPromptTokens! - overheadTokens - summaryReserve - separatorSlack,
      )
    : totalInputTokens;

  const perMsgCharCap = Math.max(1, Math.floor(transcriptBudget * 2));
  const clipChars = Math.max(1, Math.floor(perMsgCharCap * 0.25));
  const exchanges = groupCompactionExchanges(messages);
  const LEVELS = [0, 1, 2, 3, 4];
  const renders = exchanges.map((indices) =>
    LEVELS.map((level) => renderCompactionExchange(messages, indices, level, perMsgCharCap, clipChars)),
  );
  const sizeMemo = new Map<string, number>();
  const sizeOf = (exchange: number, level: number): number => {
    const key = `${exchange}:${level}`;
    const hit = sizeMemo.get(key);
    if (hit !== undefined) return hit;
    const text = renders[exchange][level];
    const value = text ? estimateTokens(text, model) + 4 : 0;
    sizeMemo.set(key, value);
    return value;
  };

  const levels = exchanges.map(() => 0);
  let usedTokens = exchanges.reduce((sum, _, i) => sum + sizeOf(i, 0), 0);
  const firstUserExchange = exchanges.findIndex(
    (indices) => messages[indices[0]].role === "user",
  );
  const newestExchange = exchanges.length - 1;

  // opencode's flattenAndDropOldest: every exchange reaches a level before any
  // reaches the next one, so detail is lost from the oldest history first. The
  // newest exchange is never omitted and the task anchor always survives.
  for (let level = 1; level <= 4 && usedTokens > transcriptBudget; level++) {
    for (let i = 0; i < exchanges.length && usedTokens > transcriptBudget; i++) {
      if (levels[i] >= level) continue;
      if (level >= 4 && (i === newestExchange || i === firstUserExchange)) continue;
      usedTokens += sizeOf(i, level) - sizeOf(i, levels[i]);
      levels[i] = level;
    }
  }

  let transcript = exchanges
    .map((_, i) => renders[i][levels[i]])
    .filter(Boolean)
    .join("\n\n---\n\n");
  let truncatedForBudget = levels.some((level) => level > 0);
  let includedMessages = exchanges.reduce((count, indices, i) => {
    const level = levels[i];
    if (level >= 4) return count;
    return (
      count +
      indices.filter((idx) => {
        const role = messages[idx].role;
        if (level >= 3) return role === "user";
        if (level >= 2) return role !== "tool";
        return true;
      }).length
    );
  }, 0);

  if (!transcript) {
    // Nothing renderable within the budget: hard-slice the anchor/latest.
    const fallbackIdx =
      firstUserExchange >= 0 ? exchanges[firstUserExchange][0] : messages.length - 1;
    transcript = capCompactionMessageContent(messages[fallbackIdx], perMsgCharCap).slice(
      0,
      Math.max(1, transcriptBudget * 4),
    );
    includedMessages = 1;
    truncatedForBudget = true;
  }

  let prompt = applyScrub(build(transcript));
  let estimatedTokens = estimateTokens(prompt, model);

  // Final safety pass in case scrubPrompt or separators pushed tokens slightly past limit.
  if (hasBudget && estimatedTokens > maxPromptTokens! - summaryReserve && transcript.length > separatorSlack) {
    const allowedPrompt = Math.max(
      overheadTokens + Math.max(1, Math.floor(maxPromptTokens! * 0.05)),
      maxPromptTokens! - summaryReserve,
    );
    const ratio = Math.max(0.1, (allowedPrompt - overheadTokens) / Math.max(1, estimatedTokens - overheadTokens));
    const targetChars = Math.max(1, Math.floor(transcript.length * ratio * 0.9));
    transcript = transcript.slice(0, targetChars) + "\n…[transcript trimmed to fit compaction budget]";
    prompt = applyScrub(build(transcript));
    estimatedTokens = estimateTokens(prompt, model);
    truncatedForBudget = true;
  }

  return {
    prompt,
    transcript,
    includedMessages,
    totalMessages: messages.length,
    estimatedTokens,
    truncatedForBudget,
  };
}

/**
 * The summary stream hit its output limit: the partial text is cut mid-summary
 * and must not be persisted as if it were complete.
 */
export class CompactionIncompleteError extends Error {
  constructor(message = "Compaction summary reached the output token limit") {
    super(message);
    this.name = "CompactionIncompleteError";
  }
}

export interface CompactionStreamCallbacks {  onStart?: (info: {
    compactionId: string;
    via: CompactionVia;
    droppedCount: number;
    tokensBefore: number;
    phase: CompactionPhase;
  }) => void;
  onPhase?: (info: {
    compactionId: string;
    phase: CompactionPhase;
    prunedTokensFreed?: number;
  }) => void;
  onDelta?: (info: {
    compactionId: string;
    content: string;
    phase: CompactionPhase;
  }) => void;
  onDone?: (info: {
    compactionId: string;
    via: CompactionVia;
    dropped: number;
    tokensBefore: number;
    tokensAfter: number;
    summaryText: string;
    usedFallback: boolean;
    error?: string;
  }) => void;
}

export interface StreamingCompactionOptions {
  compactionId?: string;
  via: CompactionVia;
  messages: HistoryMessage[];
  previousSummary?: string;
  maxPromptTokens?: number;
  model?: string;
  tokensBefore?: number;
  buildPrompt?: (transcript: string) => string;
  scrubPrompt?: (prompt: string) => string;
  callbacks?: CompactionStreamCallbacks;
  signal?: AbortSignal;
  /** Caller context-governance settings — honored by the pre-summary prune. */
  contextConfig?: Partial<ContextConfig>;
  /** Resolved model context window — scopes the pre-summary protection window. */
  contextWindow?: number;
  streamSummary: (prompt: string, onDelta: (chunk: string) => void) => Promise<string>;
}

export interface StreamingCompactionResult {
  compactionId: string;
  summaryText: string;
  tokensBefore: number;
  tokensAfter: number;
  usedFallback: boolean;
  promptInfo: FittedCompactionPrompt;
}

/**
 * Bound a generated summary so it cannot re-overflow the context it shrinks.
 * The cap is 30% of the compaction budget (~4 chars/token) — derived from the
 * model window via the caller, never a fixed ceiling. Truncation keeps the
 * head (Objective/Timeline) and the tail (Next Steps/Relevant Files) — a
 * pure head-slice would silently drop the actionable final sections.
 */
function capCompactionSummary(text: string, budgetTokens?: number): string {
  const trimmed = text.trim();
  if (!(typeof budgetTokens === "number" && Number.isFinite(budgetTokens) && budgetTokens > 0)) {
    return trimmed;
  }
  const charCap = Math.max(1, Math.floor(budgetTokens * 0.3) * 4);
  if (trimmed.length <= charCap) return trimmed;
  const marker = "\n\n…[summary middle truncated to fit the context budget]\n\n";
  const bodyCap = Math.max(1, charCap - marker.length);
  const headChars = Math.floor(bodyCap * 0.7);
  const tailChars = Math.max(0, bodyCap - headChars);
  return (
    trimmed.slice(0, headChars) +
    marker +
    (tailChars > 0 ? trimmed.slice(-tailChars) : "")
  );
}

const SUMMARY_TEMPLATE_HEADINGS = COMPACTION_SUMMARY_TEMPLATE.split("\n")
  .map((line) => line.trim())
  .filter((line) => line.startsWith("## "));

const SUMMARY_TEMPLATE_NUDGE =
  "The previous response did not fill in the required summary template. Do not call tools. Return the summary as text using the exact section headings from the template.";

/** opencode-style check: the reply must carry at least one template heading. */
function hasSummaryTemplate(text: string): boolean {
  if (!text.trim()) return false;
  const lines = new Set(text.split("\n").map((line) => line.trim()));
  return SUMMARY_TEMPLATE_HEADINGS.some((heading) => lines.has(heading));
}

function generateCompactionId(): string {  try {
    const fn = (globalThis as { crypto?: { randomUUID?: () => string } })?.crypto?.randomUUID;
    if (typeof fn === "function") return `cmp_${fn.call((globalThis as { crypto: Crypto }).crypto)}`;
  } catch { /* fallback below */ }
  return `cmp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Orchestrate real-time streaming compaction:
 * 1) Emit `onStart` (`phase: "pruning"`)
 * 2) Prune tool outputs and fit transcript into `maxPromptTokens`
 * 3) Emit `onPhase` (`phase: "summarizing"`)
 * 4) Stream summary tokens via `streamSummary(prompt, onDelta)` -> `callbacks.onDelta`
 * 5) Fall back to `compactConversation` on empty/error (unless aborted) and emit `onDone`.
 */
export async function runStreamingCompaction(
  opts: StreamingCompactionOptions,
): Promise<StreamingCompactionResult> {
  const compactionId = opts.compactionId ?? generateCompactionId();
  const tokensBefore =
    opts.tokensBefore ??
    opts.messages.reduce((s, m) => s + estimateMessageTokens(m, opts.model), 0);

  opts.callbacks?.onStart?.({
    compactionId,
    via: opts.via,
    droppedCount: opts.messages.length,
    tokensBefore,
    phase: "pruning",
  });

  const pruned = pruneOldToolOutputs(opts.messages, {
    ...opts.contextConfig,
    contextWindow: opts.contextWindow,
  });
  const promptInfo = fitCompactionPrompt({
    messages: pruned.messages,
    previousSummary: opts.previousSummary,
    maxPromptTokens: opts.maxPromptTokens,
    model: opts.model,
    buildPrompt: opts.buildPrompt,
    scrubPrompt: opts.scrubPrompt,
  });

  opts.callbacks?.onPhase?.({
    compactionId,
    phase: "summarizing",
    prunedTokensFreed: pruned.tokensFreed,
  });

  let streamedBuf = "";
  let summaryText = "";
  let errorMsg: string | undefined;
  let usedFallback = false;

  if (!opts.signal?.aborted) {
    try {
      const returned = await opts.streamSummary(promptInfo.prompt, (chunk) => {
        if (!chunk) return;
        streamedBuf += chunk;
        opts.callbacks?.onDelta?.({
          compactionId,
          content: chunk,
          phase: "summarizing",
        });
      });
      summaryText = (returned || streamedBuf).trim();
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
      // A summary cut off by the output limit is unusable; let the
      // deterministic structured summary take over.
      summaryText = err instanceof CompactionIncompleteError ? "" : streamedBuf.trim();
    }
  } else {
    errorMsg = "Aborted";
  }

  // opencode nudges once when the reply ignores the summary template, then
  // fails; here a still-unusable reply falls through to the deterministic
  // structured summary so the run can continue. The retry is not streamed so
  // the compaction banner only shows the first attempt.
  if (summaryText && !hasSummaryTemplate(summaryText) && !opts.signal?.aborted) {
    try {
      const nudged = await opts.streamSummary(
        `${promptInfo.prompt}\n\n${SUMMARY_TEMPLATE_NUDGE}`,
        () => {},
      );
      if (nudged.trim()) summaryText = nudged.trim();
    } catch (err) {
      errorMsg ??= err instanceof Error ? err.message : String(err);
    }
    if (!hasSummaryTemplate(summaryText)) summaryText = "";
  }

  if (!summaryText && !opts.signal?.aborted) {
    usedFallback = true;
    const fallbackBudget = opts.maxPromptTokens ?? tokensBefore;
    const rawFallback = compactConversation(
      opts.messages,
      fallbackBudget > 0 ? Math.floor(fallbackBudget * 0.3) * 4 : undefined,
    );
    summaryText = opts.scrubPrompt ? opts.scrubPrompt(rawFallback) : rawFallback;
    if (summaryText && streamedBuf.length === 0) {
      opts.callbacks?.onDelta?.({
        compactionId,
        content: summaryText,
        phase: "summarizing",
      });
    }
  }

  // A runaway summary must not re-overflow the context it was meant to shrink.
  summaryText = capCompactionSummary(summaryText, opts.maxPromptTokens ?? tokensBefore);

  const tokensAfter = estimateTokens(summaryText, opts.model);
  opts.callbacks?.onDone?.({
    compactionId,
    via: opts.via,
    dropped: opts.messages.length,
    tokensBefore,
    tokensAfter,
    summaryText,
    usedFallback,
    ...(errorMsg ? { error: errorMsg } : {}),
  });

  return {
    compactionId,
    summaryText,
    tokensBefore,
    tokensAfter,
    usedFallback,
    promptInfo,
  };
}
