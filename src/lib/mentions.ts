/**
 * Parser for inline @mentions (@file, @folder, @skill, @mcp, @agent, @git,
 * @rule, @terminal, bare paths) and leading slash commands in composer inputs.
 */


export type MentionType = "file" | "folder" | "skill" | "mcp" | "agent" | "terminal" | "git" | "rule";

export interface ParsedMention {
  type: MentionType;
  /** e.g. "src/math.ts" for file, "web-search" for skill */
  id: string;
  /** The full matched text, e.g. "@file:src/math.ts". */
  raw: string;
  startIndex: number;
  endIndex: number;
}

export interface ParsedCommand {
  /** Lowercased command name without the leading slash, e.g. "clear". */
  command: string;
  /** Everything after the command on the first line, trimmed. */
  args: string;
  /** The full matched text, e.g. "/clear" or "/agent coder". */
  raw: string;
}

// Characters that should never appear inside a mention id. This is the
// negative space — anything that's NOT one of these is allowed.
const ID_STOP = /[\s@<>[\]{}`|\\()'",;:!]/;

// Matches typed mentions (@type:id) supporting bare tokens and open/closed quotes.
// Case-insensitive on the type so `@File:` / `@SKILL:` behave like their
// lowercase forms; the type is normalized when the mention is recorded.
// Capture order (2..6): closed-double | closed-single | open-double | open-single | bare.
const TYPED_MENTION_RE =
  /@(file|folder|skill|mcp|agent|terminal|git|rule):(?:"([^"]+)"|'([^']+)'|"([^"]*)|'([^']*)|([^\s@<>[\]{}`|\\()'",;:!]+))/gi;

// Matches bare file mentions requiring relative/absolute prefix or dot-extension.
const BARE_FILE_MENTION_RE =
  /(?<![A-Za-z0-9._-])@(?:\.{1,2}\/[^\s@<>[\]{}`|\\()'",;:!]+|[a-zA-Z0-9._\-/\\]+\.[a-zA-Z][a-zA-Z0-9]*)/g;

// Matches bare standalone context mentions (`@git`, `@terminal`, `@rule`).
const CONTEXT_MENTION_RE = /(?<![A-Za-z0-9._-])@(git|terminal|rule)(?![A-Za-z0-9_:])/gi;

const KNOWN_COMMANDS = new Set(["clear", "compact", "mode", "model", "git", "files", "context", "agent", "help"]);

/** Common shorthands for the built-in slash commands. */
const COMMAND_ALIASES: Record<string, string> = {
  new: "clear",
  reset: "clear",
  compress: "compact",
  commands: "help",
  status: "git",
  ls: "files",
  ctx: "context",
  tokens: "context",
  agents: "agent",
  models: "model",
};

/** Parse all @mentions in document order with typed mentions taking precedence over bare paths. */
export function parseMentions(text: string): ParsedMention[] {
  if (!text || typeof text !== "string") return [];
  const out: ParsedMention[] = [];
  // Track claimed character ranges so the bare matcher doesn't double-count a
  // span already matched by the typed matcher.
  const taken: Array<[number, number]> = [];
  const overlaps = (s: number, e: number) =>
    taken.some(([a, b]) => s < b && e > a);

  // 1. Typed mentions.
  TYPED_MENTION_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TYPED_MENTION_RE.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    const type = m[1].toLowerCase() as MentionType;
    // Groups 2-6: closed-double, closed-single, open-double, open-single, bare.
    const id = m[2] || m[3] || m[4] || m[5] || m[6] || "";
    if (!id) continue;
    if (overlaps(start, end)) continue;
    // Repeating the same mention must not duplicate its (possibly huge) context.
    if (out.some((x) => x.type === type && x.id === id)) continue;
    out.push({ type, id, raw: m[0], startIndex: start, endIndex: end });
    taken.push([start, end]);
  }

  // 2. Standalone context mentions (@git, @terminal, @rule).
  CONTEXT_MENTION_RE.lastIndex = 0;
  while ((m = CONTEXT_MENTION_RE.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (overlaps(start, end)) continue;
    const type = m[1].toLowerCase() as MentionType;
    if (out.some((x) => x.type === type)) continue;
    out.push({ type, id: type, raw: m[0], startIndex: start, endIndex: end });
    taken.push([start, end]);
  }

  // 3. Bare file-path mentions.
  BARE_FILE_MENTION_RE.lastIndex = 0;
  while ((m = BARE_FILE_MENTION_RE.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (overlaps(start, end)) continue;
    // The captured group is everything after `@`.
    const id = m[0].slice(1);
    if (!id) continue;
    // Defensive: a trailing punctuation char like `.` at end of sentence
    // (e.g. "see @file.txt.") should be stripped. The regex already stops at
    // most punctuation, but a trailing `.` on a bare path can sneak through
    // when the extension capture is greedy. Trim a single trailing `.`.
    const trimmedId = id.endsWith(".") && id.length > 1 ? id.slice(0, -1) : id;
    const raw = trimmedId === id ? m[0] : m[0].slice(0, -1);
    const rawEnd = start + raw.length;
    out.push({
      type: "file",
      id: trimmedId,
      raw,
      startIndex: start,
      endIndex: rawEnd,
    });
    taken.push([start, rawEnd]);
  }

  out.sort((a, b) => a.startIndex - b.startIndex);
  return out;
}

/** Parse leading slash command and args from first line. Case-insensitive; returns null if unknown. */
export function parseCommands(text: string): ParsedCommand | null {
  if (!text || typeof text !== "string") return null;
  // Allow leading whitespace, then `/`, then a word, then optionally `args`
  // until the end of the first line.
  const m = /^\s*\/([a-zA-Z][a-zA-Z0-9_-]*)[ \t]*([^\r\n]*)?/.exec(text);
  if (!m) return null;
  let command = m[1].toLowerCase();
  if (!KNOWN_COMMANDS.has(command)) {
    command = COMMAND_ALIASES[command] ?? command;
  }
  if (!KNOWN_COMMANDS.has(command)) {
    // Resolve an unambiguous prefix (`/comp` → compact) but leave genuinely
    // unknown slashes as plain text: `/boost`, `/plan`, and path-like inputs
    // are prompt conventions the model should still see.
    const prefixed = [...KNOWN_COMMANDS].filter((c) => c.startsWith(command));
    if (prefixed.length !== 1) return null;
    command = prefixed[0];
  }
  const args = (m[2] || "").trim();
  const raw = m[0].trim();
  return { command, args, raw };
}

// Silence the unused-import lint for ID_STOP (kept for documentation / future use).
void ID_STOP;
