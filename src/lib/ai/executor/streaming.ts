/**
 * Provider stream plumbing: wire message/tool types, BufferedToolCallStream hold-back buffer, think-tag splitter, and the streamed-delta sanitizer.
 */
import type { MeasuredUsage } from "@/lib/ai/provider-payloads";
import { PUBLIC_BUILTIN_TOOLS } from "@/lib/ai/tools";
import {
  KNOWN_TOOL_NAMES,
  THINK_TAGS_RE,
  THINK_UNCLOSED_RE,
  THINK_STANDALONE_CLOSE_RE,
  MODEL_SELF_INSTRUCTIONS_RE,
} from "./tool-parsing";

/** Native tool call accumulated from streamed OpenAI function deltas. */
export interface NativeToolCall {
  id: string;
  name: string;
  arguments: string;
  thought_signature?: string;
  thoughtSignature?: string;
}

export type StreamChunk =
  | { type: "content"; text: string }
  | { type: "thinking"; text: string }
  | { type: "signature"; signature: string }
  | { type: "tool_calls"; calls: NativeToolCall[] }
  | { type: "finish"; reason: string }
  | { type: "tools_rejected" }
  | { type: "native_compaction"; text: string }
  | { type: "usage"; usage: MeasuredUsage };

export type OpenAIContentBlock =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

/** OpenAI-format message with tool_calls and tool_call_id for conversation history. */
export interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null | OpenAIContentBlock[];
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  cache_control?: { type: "ephemeral" };
  /** Verbatim thinking text echoed on assistant turns (required by DeepSeek/Puter APIs). */
  reasoning_content?: string;
}

/** Anthropic-format content block supporting text, image, tool_use, and tool_result. */
export type AnthropicContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | {
      type: "tool_result";
      tool_use_id: string;
      content:
        | string
        | Array<
            | { type: "text"; text: string }
            | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
          >;
      is_error?: boolean;
    };

export interface AnthropicMessage {
  role: "user" | "assistant";
  content: string | AnthropicContentBlock[];
}

/** Builds OpenAI function-calling tools schema array. */
export function buildOpenAITools(
  enabledToolNames: string[],
): Array<{ type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }> {
  return PUBLIC_BUILTIN_TOOLS.filter((t) => enabledToolNames.includes(t.name)).map(
    (t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      },
    }),
  );
}

/** Builds Anthropic tools schema array. */
export function buildAnthropicTools(
  enabledToolNames: string[],
): Array<{ name: string; description: string; input_schema: Record<string, unknown> }> {
  return PUBLIC_BUILTIN_TOOLS.filter((t) => enabledToolNames.includes(t.name)).map(
    (t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
    }),
  );
}

/** Max chars the BufferedToolCallStream will hold back while waiting for a
 *  tool-call closing fence. Configurable via HERMOS_STREAM_BUFFER_LIMIT.
 *  Default: 100_000 (≈100KB — sufficient for any realistic tool payload
 *  while preventing multi-second UI stalls on very large writes). */
export const STREAM_BUFFER_HOLD_LIMIT: number = (() => {
  const raw = process.env.HERMOS_STREAM_BUFFER_LIMIT;
  if (!raw) return 100_000;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 100_000;
})();

export const STREAM_HOLD_PREFIXES = [
  "```tool_call",
  "<tool_call>",
  "<tool_code>",
  '{"tool":',
  "<dsml",
];

export function trailingPartialStarterLen(tail: string): number {
  const maxCheck = Math.min(tail.length, 32);
  const slice = tail.slice(tail.length - maxCheck);
  for (let i = slice.length - 1; i >= 0; i--) {
    const ch = slice[i];
    if (ch !== "<" && ch !== "`" && ch !== "{") continue;
    const candidate = slice.slice(i);
    const lower = candidate.toLowerCase();
    if (STREAM_HOLD_PREFIXES.some((p) => p.startsWith(lower))) {
      return candidate.length;
    }
    if (ch === "<") {
      const m = /^<([a-zA-Z_][a-zA-Z0-9_]*)$/.exec(candidate);
      if (m) {
        const tagLower = m[1].toLowerCase();
        for (const name of KNOWN_TOOL_NAMES) {
          if (name.toLowerCase().startsWith(tagLower)) {
            return candidate.length;
          }
        }
      }
      if (/^<\s*[｜|]?\s*(?:dsml(?:\s*[｜|]\s*(?:tool_calls|invoke)?)?)?$/i.test(candidate)) {
        return candidate.length;
      }
    }
    if (ch === "{" && /^\{\s*"(?:t(?:o(?:o(?:l(?:"(?:\s*(?::(?:\s*")?)?)?)?)?)?)?)?$/i.test(candidate)) {
      return candidate.length;
    }
  }
  return 0;
}

export type ActiveToolHold =
  | { kind: "fence"; openerLen: number; scanPos: number }
  | { kind: "xml_tool"; closeTag: string; openerLen: number; scanPos: number }
  | { kind: "json"; scanPos: number; depth: number; inStr: boolean; esc: boolean }
  | { kind: "dsml"; closeRe: RegExp; scanPos: number }
  | { kind: "known_tag"; tagName: string; openerEnd: number; scanPos: number; inTagHeader: boolean };

/** Buffers partial streaming output to hide incomplete tool-call syntax before emitting to the client. */
export class BufferedToolCallStream {
  private fullText = "";
  private emittedUpTo = 0;
  private activeHold: ActiveToolHold | null = null;
  private readonly enabled: boolean;

  constructor(enabled = true) {
    this.enabled = enabled;
  }

  /** Push a delta. Returns the portion that is safe to emit to the frontend now. */
  push(delta: string): string {
    if (!delta) return "";
    this.fullText += delta;
    if (!this.enabled) {
      this.emittedUpTo = this.fullText.length;
      return delta;
    }
    return this.drainTail();
  }

  private findEarliestStarter(tail: string): { idx: number; hold: ActiveToolHold } | null {
    const starterRe =
      /```tool_call|<tool_call>|<tool_code>|\{"tool"\s*:\s*"|<\s*[｜|]?\s*DSML\s*[｜|]\s*(?:tool_calls|invoke)|<([a-zA-Z_][a-zA-Z0-9_]*)(?=[\s>/])/gi;
    let m: RegExpExecArray | null;
    while ((m = starterRe.exec(tail)) !== null) {
      const match = m[0];
      const idx = m.index;
      if (m[1]) {
        const tag = m[1];
        if (!KNOWN_TOOL_NAMES.has(tag)) {
          continue; // Never buffer ordinary HTML/JSX/XML/TS generic tags like <div> or <T>
        }
        return {
          idx,
          hold: {
            kind: "known_tag",
            tagName: tag,
            openerEnd: this.emittedUpTo + idx + match.length,
            scanPos: this.emittedUpTo + idx + match.length,
            inTagHeader: true,
          },
        };
      }
      const lower = match.toLowerCase();
      if (lower.startsWith("```tool_call")) {
        return {
          idx,
          hold: { kind: "fence", openerLen: match.length, scanPos: this.emittedUpTo + idx + match.length },
        };
      }
      if (lower === "<tool_call>" || lower === "<tool_code>") {
        return {
          idx,
          hold: {
            kind: "xml_tool",
            closeTag: lower === "<tool_call>" ? "</tool_call>" : "</tool_code>",
            openerLen: match.length,
            scanPos: this.emittedUpTo + idx + match.length,
          },
        };
      }
      if (lower.startsWith("{")) {
        return {
          idx,
          hold: {
            kind: "json",
            scanPos: this.emittedUpTo + idx + 1,
            depth: 1,
            inStr: false,
            esc: false,
          },
        };
      }
      const closeRe = /<\/\s*[｜|]?\s*DSML\s*[｜|]\s*(?:tool_calls|invoke)\s*>/i;
      return {
        idx,
        hold: { kind: "dsml", closeRe, scanPos: this.emittedUpTo + idx + match.length },
      };
    }
    return null;
  }

  private tryCompleteHold(): number | null {
    const hold = this.activeHold;
    if (!hold) return null;
    const text = this.fullText;
    switch (hold.kind) {
      case "fence": {
        const closeIdx = text.indexOf("```", Math.max(hold.scanPos, this.emittedUpTo + hold.openerLen));
        if (closeIdx !== -1) return closeIdx + 3;
        hold.scanPos = Math.max(hold.scanPos, text.length - 2);
        return null;
      }
      case "xml_tool": {
        const searchFrom = Math.max(hold.scanPos, this.emittedUpTo + hold.openerLen);
        const closeIdx = text.slice(searchFrom).toLowerCase().indexOf(hold.closeTag);
        if (closeIdx !== -1) return searchFrom + closeIdx + hold.closeTag.length;
        hold.scanPos = Math.max(searchFrom, text.length - hold.closeTag.length);
        return null;
      }
      case "json": {
        for (let i = hold.scanPos; i < text.length; i++) {
          const ch = text[i];
          if (hold.inStr) {
            if (hold.esc) { hold.esc = false; continue; }
            if (ch === "\\") { hold.esc = true; continue; }
            if (ch === '"') hold.inStr = false;
            continue;
          }
          if (ch === '"') { hold.inStr = true; continue; }
          if (ch === "{") hold.depth++;
          else if (ch === "}") {
            hold.depth--;
            if (hold.depth === 0) {
              hold.scanPos = i + 1;
              return i + 1;
            }
          }
        }
        hold.scanPos = text.length;
        return null;
      }
      case "dsml": {
        const slice = text.slice(hold.scanPos);
        const m = hold.closeRe.exec(slice);
        if (m) return hold.scanPos + m.index + m[0].length;
        hold.scanPos = Math.max(hold.scanPos, text.length - 32);
        return null;
      }
      case "known_tag": {
        if (hold.inTagHeader) {
          for (let i = hold.scanPos; i < text.length; i++) {
            const ch = text[i];
            if (ch === "/" && text[i + 1] === ">") {
              return i + 2;
            }
            if (ch === ">") {
              hold.inTagHeader = false;
              hold.scanPos = i + 1;
              break;
            }
          }
          if (hold.inTagHeader) {
            hold.scanPos = text.length;
            return null;
          }
        }
        const closeTag = `</${hold.tagName}>`.toLowerCase();
        const closeIdx = text.slice(hold.scanPos).toLowerCase().indexOf(closeTag);
        if (closeIdx !== -1) return hold.scanPos + closeIdx + closeTag.length;
        hold.scanPos = Math.max(hold.scanPos, text.length - closeTag.length);
        return null;
      }
    }
  }

  /** Walk the unemitted tail and emit completed prose outside tool-call blocks. */
  private drainTail(): string {
    let out = "";
    while (true) {
      if (this.activeHold) {
        const endPos = this.tryCompleteHold();
        if (endPos !== null) {
          this.emittedUpTo = endPos;
          this.activeHold = null;
          continue;
        }
        if (this.fullText.length - this.emittedUpTo > STREAM_BUFFER_HOLD_LIMIT) {
          out += this.fullText.slice(this.emittedUpTo);
          this.emittedUpTo = this.fullText.length;
          this.activeHold = null;
        }
        return out;
      }

      const tail = this.fullText.slice(this.emittedUpTo);
      if (!tail) return out;

      const starter = this.findEarliestStarter(tail);
      if (!starter) {
        const holdBack = trailingPartialStarterLen(tail);
        const safeLen = tail.length - holdBack;
        if (safeLen > 0) {
          out += tail.slice(0, safeLen);
          this.emittedUpTo += safeLen;
        }
        return out;
      }

      if (starter.idx > 0) {
        out += tail.slice(0, starter.idx);
        this.emittedUpTo += starter.idx;
      }
      this.activeHold = starter.hold;
    }
  }

  /**
   * Flush at end-of-stream. If a tool-call block was started but never
   * closed, emit it as plain content (so the user sees what the model
   * actually produced rather than a silent drop).
   */
  flush(): string {
    this.activeHold = null;
    const remaining = this.fullText.slice(this.emittedUpTo);
    this.emittedUpTo = this.fullText.length;
    return remaining;
  }

  /** The full accumulated text (including tool-call blocks). */
  getFullText(): string {
    return this.fullText;
  }
}

export const THINK_OPEN_NAMES = ["think", "thinking", "thought", "reasoning", "cot", "details"] as const;

/**
 * Incremental O(delta.length) streaming splitter for inline `<think>...</think>` blocks.
 * Handles tags split across arbitrary token boundaries without holding back normal prose.
 */
export class ThinkTagStreamSplitter {
  private pending = "";
  private inThink = false;

  private matchTagAt(str: string, idx: number, closing: boolean): { len: number } | null {
    if (str[idx] !== "<") return null;
    let pos = idx + 1;
    if (closing) {
      if (str[pos] !== "/") return null;
      pos++;
    }
    const lower = str.slice(pos, pos + 12).toLowerCase();
    for (const name of THINK_OPEN_NAMES) {
      if (lower.startsWith(name + ">")) {
        return { len: (closing ? 2 : 1) + name.length + 1 };
      }
    }
    return null;
  }

  private trailingPartialThinkTagLen(str: string, closing: boolean): number {
    const start = Math.max(0, str.length - 14);
    const lt = str.lastIndexOf("<");
    if (lt < start) return 0;
    const tail = str.slice(lt).toLowerCase();
    const prefix = closing ? "</" : "<";
    if (!tail.startsWith(prefix)) {
      if (closing && tail === "<") return 1;
      return 0;
    }
    const afterPrefix = tail.slice(prefix.length);
    for (const name of THINK_OPEN_NAMES) {
      if ((name + ">").startsWith(afterPrefix)) {
        return tail.length;
      }
    }
    return 0;
  }

  push(chunk: string): Array<{ kind: "thinking" | "content"; text: string }> {
    if (!chunk) return [];
    this.pending += chunk;
    const out: Array<{ kind: "thinking" | "content"; text: string }> = [];

    while (this.pending.length > 0) {
      const lt = this.pending.indexOf("<");
      if (lt === -1) {
        out.push({ kind: this.inThink ? "thinking" : "content", text: this.pending });
        this.pending = "";
        break;
      }
      if (lt > 0) {
        out.push({ kind: this.inThink ? "thinking" : "content", text: this.pending.slice(0, lt) });
        this.pending = this.pending.slice(lt);
      }
      // Now pending starts with "<". Check if it's the target tag (</...> when inThink, <...> when !inThink)
      const tagMatch = this.matchTagAt(this.pending, 0, this.inThink);
      if (tagMatch) {
        this.pending = this.pending.slice(tagMatch.len);
        this.inThink = !this.inThink;
        continue;
      }
      // Also handle standalone </think> when not inThink
      if (!this.inThink) {
        const closeMatch = this.matchTagAt(this.pending, 0, true);
        if (closeMatch) {
          this.pending = this.pending.slice(closeMatch.len);
          continue;
        }
      }
      const partialLen = Math.max(
        this.trailingPartialThinkTagLen(this.pending, this.inThink),
        !this.inThink ? this.trailingPartialThinkTagLen(this.pending, true) : 0,
      );
      if (partialLen === this.pending.length) {
        break; // wait for next chunk to complete the tag
      }
      // Not a think tag — emit "<" and continue scanning
      const nextLt = this.pending.indexOf("<", 1);
      const emitEnd = nextLt === -1 ? this.pending.length : nextLt;
      out.push({ kind: this.inThink ? "thinking" : "content", text: this.pending.slice(0, emitEnd) });
      this.pending = this.pending.slice(emitEnd);
    }
    return out;
  }

  flush(): Array<{ kind: "thinking" | "content"; text: string }> {
    if (!this.pending) return [];
    const text = this.pending;
    this.pending = "";
    return [{ kind: this.inThink ? "thinking" : "content", text }];
  }
}

/**
 * Incremental O(delta.length) streaming prose sanitizer.
 * Strips think-tag remnants, model self-instructions, and echoed tool results
 * without re-scanning the entire accumulated response on every token.
 */
export class StreamingDeltaSanitizer {
  private pending = "";
  private activeBlock: "think" | "tool_result_xml" | "tool_result_fence" | "eol_echo" | null = null;
  private lineBuf = "";
  private prevTrimmedLine: string | null = null;

  private emitCleanedSegment(segment: string): string {
    if (!segment) return "";
    let nl = segment.indexOf("\n");
    if (nl === -1) {
      this.lineBuf += segment;
      const out = this.lineBuf;
      this.lineBuf = "";
      return out;
    }
    let out = "";
    let start = 0;
    while (nl !== -1) {
      const lineContent = this.lineBuf + segment.slice(start, nl);
      const trimmed = lineContent.trim();
      if (!(trimmed && trimmed === this.prevTrimmedLine)) {
        out += lineContent + "\n";
      }
      this.prevTrimmedLine = trimmed || null;
      this.lineBuf = "";
      start = nl + 1;
      nl = segment.indexOf("\n", start);
    }
    if (start < segment.length) {
      out += segment.slice(start);
    }
    return out;
  }

  push(delta: string): string {
    if (!delta) return "";
    this.pending += delta;
    let out = "";

    while (this.pending.length > 0) {
      if (this.activeBlock === "think") {
        const closeMatch = /<\/(?:think|thinking|thought|reasoning|cot|details)>/i.exec(this.pending);
        if (!closeMatch) {
          this.pending = this.pending.length > 20 ? this.pending.slice(-20) : this.pending;
          break;
        }
        this.pending = this.pending.slice(closeMatch.index + closeMatch[0].length);
        this.activeBlock = null;
        continue;
      }
      if (this.activeBlock === "tool_result_xml") {
        const closeMatch = /<\/tool_result>/i.exec(this.pending);
        if (!closeMatch) {
          this.pending = this.pending.length > 20 ? this.pending.slice(-20) : this.pending;
          break;
        }
        this.pending = this.pending.slice(closeMatch.index + closeMatch[0].length);
        this.activeBlock = null;
        continue;
      }
      if (this.activeBlock === "tool_result_fence") {
        const closeIdx = this.pending.indexOf("```");
        if (closeIdx === -1) {
          this.pending = this.pending.length > 4 ? this.pending.slice(-4) : this.pending;
          break;
        }
        this.pending = this.pending.slice(closeIdx + 3);
        this.activeBlock = null;
        continue;
      }
      if (this.activeBlock === "eol_echo") {
        const nl = this.pending.indexOf("\n");
        if (nl === -1) {
          this.pending = "";
          break;
        }
        this.pending = this.pending.slice(nl); // keep "\n" for line tracking
        this.activeBlock = null;
        continue;
      }

      // Scan for any potential suppressible starter
      const triggerRe = /<|```tool_result|\[(?:Response interrupted|Only one tool)|(?:^|\n)(?:Tool\s+"|tool_result\s*:)/i;
      const m = triggerRe.exec(this.pending);
      if (!m) {
        // Hold back a tiny trailing prefix if it could start one of our patterns
        const tailMatch = /(?:<[^>]{0,24}|`{1,3}[a-z_]{0,12}|\[[a-z ]{0,24}|(?:^|\n)\s*(?:Tool(?:\s+"[^"]*"?)?|tool_result\s*:?))$/i.exec(this.pending);
        if (tailMatch && tailMatch[0].length < 40) {
          const safeLen = this.pending.length - tailMatch[0].length;
          if (safeLen > 0) {
            out += this.emitCleanedSegment(this.pending.slice(0, safeLen));
            this.pending = this.pending.slice(safeLen);
          }
          break;
        }
        out += this.emitCleanedSegment(this.pending);
        this.pending = "";
        break;
      }

      const idx = m.index + (m[0].startsWith("\n") ? 1 : 0);
      if (idx > 0) {
        out += this.emitCleanedSegment(this.pending.slice(0, idx));
        this.pending = this.pending.slice(idx);
      }

      const head = this.pending;
      if (head.startsWith("<")) {
        const thinkOpen = /^<(?:think|thinking|thought|reasoning|cot|details)>/i.exec(head);
        if (thinkOpen) {
          this.pending = head.slice(thinkOpen[0].length);
          this.activeBlock = "think";
          continue;
        }
        const thinkClose = /^<\/(?:think|thinking|thought|reasoning|cot|details)>/i.exec(head);
        if (thinkClose) {
          this.pending = head.slice(thinkClose[0].length);
          continue;
        }
        const trOpen = /^<tool_result[^>]*>/i.exec(head);
        if (trOpen) {
          this.pending = head.slice(trOpen[0].length);
          this.activeBlock = "tool_result_xml";
          continue;
        }
        // Incomplete tag prefix at EOF (including partial names like "<thi")? Wait for ">" up to 32 chars.
        if (head.length < 32 && !head.includes(">")) {
          const partialTag = /^<\/?([a-z_]*)/i.exec(head);
          if (partialTag) {
            const nameLower = partialTag[1].toLowerCase();
            const isExactOrFull =
              THINK_OPEN_NAMES.some((n) => n.startsWith(nameLower) || nameLower.startsWith(n)) ||
              "tool_result".startsWith(nameLower) ||
              nameLower.startsWith("tool_result");
            const isFullKnownTag =
              THINK_OPEN_NAMES.some((n) => n === nameLower) || nameLower.startsWith("tool_result");
            if (isExactOrFull && (partialTag[0].length === head.length || isFullKnownTag)) {
              break;
            }
          }
        }
        // Normal HTML/JSX/code "<" — emit "<" and continue
        out += this.emitCleanedSegment("<");
        this.pending = head.slice(1);
        continue;
      }

      if (head.toLowerCase().startsWith("```tool_result")) {
        this.pending = head.slice("```tool_result".length);
        this.activeBlock = "tool_result_fence";
        continue;
      }

      if (head.startsWith("[")) {
        const selfInstr = /^\[(?:Response interrupted[^\]]*\]|Only one tool[^\]]*\])/i.exec(head);
        if (selfInstr) {
          this.pending = head.slice(selfInstr[0].length);
          continue;
        }
        if (head.length < 80 && !head.includes("]") && /^\[(?:Response interrupted|Only one tool)/i.test(head)) {
          break;
        }
        out += this.emitCleanedSegment("[");
        this.pending = head.slice(1);
        continue;
      }

      // Line-anchored Tool "..." or tool_result:
      const echoLine = /^(?:Tool\s+"[^"]+"\s+(?:result(?:\s*\(ok=[^)]*\))?\s*:|succeeded\s*:|failed\s*:)|tool_result\s*:)/i.exec(head);
      if (echoLine) {
        this.pending = head.slice(echoLine[0].length);
        this.activeBlock = "eol_echo";
        continue;
      }
      if (head.length < 64 && !head.includes("\n") && /^(?:Tool\s+"[^"]*"?|tool_result\s*)/i.test(head)) {
        break;
      }
      out += this.emitCleanedSegment(head[0]);
      this.pending = head.slice(1);
    }

    return out;
  }

  flush(): string {
    if (this.activeBlock) {
      this.pending = "";
      this.activeBlock = null;
      return "";
    }
    const rest = this.pending
      .replace(THINK_TAGS_RE, "")
      .replace(THINK_UNCLOSED_RE, "")
      .replace(THINK_STANDALONE_CLOSE_RE, "")
      .replace(MODEL_SELF_INSTRUCTIONS_RE, "");
    this.pending = "";
    return this.emitCleanedSegment(rest);
  }
}
