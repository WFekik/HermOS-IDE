/**
 * Model-output tool-call parsing: fenced/JSON/XML/DSML extraction, tool-result echo stripping, and repair nudges.
 */

export const TOOL_CALL_FENCE_RE = /```tool_call\s*([\s\S]*?)```/gi;
export const TOOL_CALL_JSON_RE = /\{"tool"\s*:\s*"([^"]+)"\s*,\s*"args"\s*:\s*(\{[\s\S]*?\})\}/g;
// Any fenced block (with any/no language tag).
export const ANY_FENCE_RE = /```([a-zA-Z0-9_+-]*)\s*\n([\s\S]*?)```/g;
// A leading comment like `// edit_file` or `# run_command` naming a tool.
export const LEADING_TOOL_COMMENT_RE = /^(?:\/\/|#)\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\n([\s\S]*)$/;
// XML-style tool calls: <tool_call>{"tool":"name","args":{...}}</tool_call>
// Also matches <tool_code>...</tool_code> (some models use this variant)
export const XML_TOOL_CALL_RE = /<(?:tool_call|tool_code)>\s*([\s\S]*?)<\/(?:tool_call|tool_code)>/gi;
// XML-style tool calls with tag name: <list_directory><path>.</path></list_directory>
export const XML_TAG_TOOL_RE = /<([a-zA-Z_][a-zA-Z0-9_]*)>([\s\S]*?)<\/\1>/gi;
// DSML format: <｜DSML｜tool_calls><｜DSML｜invoke name="tool_name"><｜DSML｜parameter name="url" string="true">value</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜tool_calls>
export const D = "(?:\\s*[｜|]\\s*)";
export const DSML_TOOL_CALL_RE = new RegExp(`<\\s*${D}?DSML${D}tool_calls\\s*>([\\s\\S]*?)<\\/\\s*${D}?DSML${D}tool_calls\\s*>`, "gi");
export const DSML_INVOKE_RE = new RegExp(`<\\s*${D}?DSML${D}invoke\\s+name="([a-zA-Z_][a-zA-Z0-9_]*)"\\s*>([\\s\\S]*?)<\\/\\s*${D}?DSML${D}invoke\\s*>`, "gi");
export const DSML_PARAM_RE = new RegExp(`<\\s*${D}?DSML${D}parameter\\s+name="([^"]+)"(?:\\s+(string|number|boolean)="true")?\\s*>([\\s\\S]*?)<\\/\\s*${D}?DSML${D}parameter\\s*>`, "gi");
// Unclosed DSML invoke (model started but didn't close):
export const DSML_INVOKE_UNCLOSED_RE = new RegExp(`<\\s*${D}?DSML${D}invoke\\s+name="([a-zA-Z_][a-zA-Z0-9_]*)"\\s*>([\\s\\S]*?)$`, "gi");
// Unclosed XML tool call: <tool_call>list_directory  or  <tool_code>read_file path="..."
// (many models emit <tool_call>/<tool_code> without a closing tag)
export const XML_TOOL_CALL_UNCLOSED_RE = /<(?:tool_call|tool_code)>\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:\n([\s\S]*?))?$/gi;
// Strip think tags that some models emit (they're internal reasoning, not tool calls)
export const THINK_TAGS_RE = /<(?:think|thinking|thought|reasoning|cot|details)>[\s\S]*?<\/(?:think|thinking|thought|reasoning|cot|details)>/gi;
// Also strip unclosed think tags (model starts thinking but never closes)
export const THINK_UNCLOSED_RE = /<(?:think|thinking|thought|reasoning|cot|details)>[\s\S]*$/gi;
// Strip standalone closing think tags (model sends closing tag without opening tag)
export const THINK_STANDALONE_CLOSE_RE = /<\/(?:think|thinking|thought|reasoning|cot|details)>/gi;
// Strip malformed opening think tags without a closing `>` (e.g. `<think` at line start or `<thinkI`)
// Some models output `<think\n\nHello` or `<thinkI have started` instead of `<think>Hello</think>`.
export const THINK_MALFORMED_OPEN_RE = /^\s*<(?:think|thinking|thought|reasoning|cot|details)[a-zA-Z0-9_-]*>?\s*/gim;
// Strip model self-instructions like "[Response interrupted by...]" and "[Only one tool...]"
export const MODEL_SELF_INSTRUCTIONS_RE = /\[Response interrupted[^\]]*\]|\[Only one tool[^\]]*\]/gi;
// Strip tool result echoes — the model sometimes copies the tool result text
// from its history into the response. The persisted tool-result format is
// `<tool_result tool="..." ok="...">...</tool_result>` (XML, deliberately
// non-natural so the model is unlikely to echo it), but historically we also
// persisted `Tool "..." succeeded: ...` / `Tool "..." result (ok=true): ...`
// shapes. This single regex catches ALL of them:
//   - `Tool "..." result (ok=true): ...`
//   - `Tool "..." result(ok=...): ...`
//   - `Tool "..." result: ...`
//   - `Tool "..." succeeded: ...`
//   - `Tool "..." failed: ...`
export const TOOL_RESULT_ECHO_RE =
  /^Tool\s+"[^"]+"\s+(?:result(?:\s*\(ok=[^)]*\))?\s*:|succeeded\s*:|failed\s*:).*$/gmi;
// Also strip the XML form if the model echoes it back verbatim (closed tag).
export const TOOL_RESULT_XML_ECHO_RE = /<tool_result[^>]*>[\s\S]*?<\/tool_result>/gi;
// Task 45 (Bug 4): Also catch UNCLOSED `<tool_result>` (model started but
// never closed the tag — happens when the response is cut mid-echo, or when
// the model just emits the opening tag as a "I'm about to write the tool
// result" prefix). Applied ONLY to the final iterContent (stripToolCallBlocks
// + parseToolCalls), NOT per-delta — otherwise a partial `<tool_result>` in
// one delta would strip everything that follows it.
export const TOOL_RESULT_XML_UNCLOSED_ECHO_RE = /<tool_result[^>]*>[\s\S]*$/gi;
// Task 45 (Bug 4): Fenced code blocks whose language tag is `tool_result`
// (the model sometimes wraps the echoed tool result in a code fence).
// Closed and unclosed variants — unclosed is final-iterContent only.
export const TOOL_RESULT_FENCE_ECHO_RE = /```tool_result\s*[\s\S]*?```/gi;
export const TOOL_RESULT_FENCE_UNCLOSED_ECHO_RE = /```tool_result\s*[\s\S]*$/gi;
// Bare `tool_result:` prefix (another echo variant).
export const TOOL_RESULT_PREFIX_ECHO_RE = /^tool_result\s*:.*$/gmi;

/** Strips safe (closed/line-anchored) tool-result echo patterns per streaming delta. */
export function stripToolResultEchoesSafe(text: string): string {
  return text
    .replace(TOOL_RESULT_ECHO_RE, "")
    .replace(TOOL_RESULT_PREFIX_ECHO_RE, "")
    .replace(TOOL_RESULT_FENCE_ECHO_RE, "")
    .replace(TOOL_RESULT_XML_ECHO_RE, "");
}

/** Strips all tool-result echo patterns (including unclosed blocks) on completed iteration content. */
export function stripToolResultEchoesFinal(text: string): string {
  return text
    .replace(TOOL_RESULT_ECHO_RE, "")
    .replace(TOOL_RESULT_PREFIX_ECHO_RE, "")
    .replace(TOOL_RESULT_FENCE_ECHO_RE, "")
    .replace(TOOL_RESULT_FENCE_UNCLOSED_ECHO_RE, "")
    .replace(TOOL_RESULT_XML_ECHO_RE, "")
    .replace(TOOL_RESULT_XML_UNCLOSED_ECHO_RE, "");
}

import { PUBLIC_BUILTIN_TOOLS } from "@/lib/ai/tools";

// Derive KNOWN_TOOL_NAMES dynamically from PUBLIC_BUILTIN_TOOLS so this list never
// goes stale when new tools are added to tools.ts. (Previously this was a
// hardcoded Set that had to be manually kept in sync — see Task 38-E.)
export const KNOWN_TOOL_NAMES: ReadonlySet<string> = new Set(
  PUBLIC_BUILTIN_TOOLS.map((t) => t.name),
);

export interface ParsedToolCall {
  toolName: string;
  args: Record<string, unknown>;
  raw: string;
  startIndex: number;
  endIndex: number;
  thought_signature?: string;
  thoughtSignature?: string;
  /** Set when native arguments were present but unparseable (truncation). */
  argsParseError?: string;
}

export function tryJson(s: string): Record<string, unknown> | null {
  try {
    let clean = (s || "").trim();
    if (clean.startsWith("```json")) {
      clean = clean.replace(/^```json\s*/, "").replace(/\s*```$/, "").trim();
    } else if (clean.startsWith("```")) {
      clean = clean.replace(/^```\s*/, "").replace(/\s*```$/, "").trim();
    }
    const v = JSON.parse(clean);
    return v && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Parse `key="value" key2="value2"` (or unquoted) into an args object. */
export function parseKeyValueArgs(s: string): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  // Quoted values first.
  const quoted = /(\w+)\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  let matched = false;
  while ((m = quoted.exec(s)) !== null) {
    out[m[1]] = m[2];
    matched = true;
  }
  // Single-quoted values.
  const single = /(\w+)\s*=\s*'([^']*)'/g;
  while ((m = single.exec(s)) !== null) {
    if (!(m[1] in out)) out[m[1]] = m[2];
    matched = true;
  }
  // Unquoted values (only for keys not already seen).
  const unquoted = /(\w+)\s*=\s*(\S+)/g;
  while ((m = unquoted.exec(s)) !== null) {
    if (!(m[1] in out)) {
      out[m[1]] = m[2];
      matched = true;
    }
  }
  return matched ? out : null;
}

export function parseToolCalls(content: string): ParsedToolCall[] {
  // Strip <think>...</think> tags (and unclosed <think> tags) before parsing.
  // These are internal reasoning that some models emit — they interfere with
  // tool-call parsing.
  let cleanContent = content.replace(THINK_TAGS_RE, "");
  cleanContent = cleanContent.replace(THINK_UNCLOSED_RE, "");
  cleanContent = cleanContent.replace(THINK_MALFORMED_OPEN_RE, "");
  cleanContent = cleanContent.replace(THINK_STANDALONE_CLOSE_RE, "");
  cleanContent = cleanContent.replace(MODEL_SELF_INSTRUCTIONS_RE, "");
  // Strip tool result echoes (final pass — includes unclosed variants since
  // we have the full iterContent here).
  cleanContent = stripToolResultEchoesFinal(cleanContent);

  const results: ParsedToolCall[] = [];
  const taken: Array<[number, number]> = [];

  const overlaps = (start: number, end: number) =>
    taken.some(([s, e]) => start < e && end > s);

  // 1. Canonical: fenced ```tool_call blocks containing {"tool":...,"args":{...}}
  const fenceMatches: Array<{ json: string; start: number; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = TOOL_CALL_FENCE_RE.exec(cleanContent)) !== null) {
    fenceMatches.push({ json: m[1].trim(), start: m.index, end: m.index + m[0].length });
  }
  for (const fm of fenceMatches) {
    const parsed = tryJson(fm.json);
    if (parsed && typeof parsed.tool === "string") {
      const args =
        parsed.args && typeof parsed.args === "object"
          ? (parsed.args as Record<string, unknown>)
          : {};
      results.push({
        toolName: parsed.tool,
        args,
        raw: content.slice(fm.start, fm.end),
        startIndex: fm.start,
        endIndex: fm.end,
      });
      taken.push([fm.start, fm.end]);
    }
  }

  // 2. Bare JSON {"tool":"...","args":{...}} anywhere in text.
  TOOL_CALL_JSON_RE.lastIndex = 0;
  while ((m = TOOL_CALL_JSON_RE.exec(cleanContent)) !== null) {
    if (overlaps(m.index, m.index + m[0].length)) continue;
    const args = tryJson(m[2]);
    if (args) {
      results.push({
        toolName: m[1],
        args,
        raw: m[0],
        startIndex: m.index,
        endIndex: m.index + m[0].length,
      });
      taken.push([m.index, m.index + m[0].length]);
    }
  }

  // 2b. XML-style: <tool_call>{"tool":"name","args":{...}}</tool_call>
  XML_TOOL_CALL_RE.lastIndex = 0;
  while ((m = XML_TOOL_CALL_RE.exec(cleanContent)) !== null) {
    if (overlaps(m.index, m.index + m[0].length)) continue;
    const parsed = tryJson(m[1].trim());
    if (parsed && typeof parsed.tool === "string") {
      const args =
        parsed.args && typeof parsed.args === "object"
          ? (parsed.args as Record<string, unknown>)
          : {};
      results.push({
        toolName: parsed.tool,
        args,
        raw: m[0],
        startIndex: m.index,
        endIndex: m.index + m[0].length,
      });
      taken.push([m.index, m.index + m[0].length]);
    }
  }

  // 2c. XML-tag-style: <list_directory><path>.</path></list_directory> or <read_file><path>src/math.ts</path></read_file>
  //     The tag name IS the tool name. Child tags are the args.
  XML_TAG_TOOL_RE.lastIndex = 0;
  while ((m = XML_TAG_TOOL_RE.exec(cleanContent)) !== null) {
    if (overlaps(m.index, m.index + m[0].length)) continue;
    const tagName = m[1];
    if (!KNOWN_TOOL_NAMES.has(tagName)) continue;
    const inner = m[2];
    // Parse child XML tags as args: <path>src/math.ts</path> → { path: "src/math.ts" }
    const args: Record<string, unknown> = {};
    const childTagRe = /<(\w+)>([\s\S]*?)<\/\1>/gi;
    let cm: RegExpExecArray | null;
    while ((cm = childTagRe.exec(inner)) !== null) {
      const key = cm[1];
      const val = cm[2].trim();
      // Try parsing as JSON first (for complex values), otherwise use as string.
      try {
        args[key] = JSON.parse(val);
      } catch {
        args[key] = val;
      }
    }
    // If no child tags found, try parsing the inner content as JSON.
    if (Object.keys(args).length === 0) {
      const innerJson = tryJson(inner.trim());
      if (innerJson) {
        Object.assign(args, innerJson);
      }
    }
    if (Object.keys(args).length > 0) {
      results.push({
        toolName: tagName,
        args,
        raw: m[0],
        startIndex: m.index,
        endIndex: m.index + m[0].length,
      });
      taken.push([m.index, m.index + m[0].length]);
    }
  }

  // 2c.1 Self-closing XML tags: <list_directory path="./"/>
  //     Some models (e.g. DeepSeek) use this format.
  const SELF_CLOSE_XML_RE = /<([a-zA-Z_][a-zA-Z0-9_]*)\s+([^>]*?)\s*\/>/g;
  SELF_CLOSE_XML_RE.lastIndex = 0;
  while ((m = SELF_CLOSE_XML_RE.exec(cleanContent)) !== null) {
    if (overlaps(m.index, m.index + m[0].length)) continue;
    const tagName = m[1];
    if (!KNOWN_TOOL_NAMES.has(tagName)) continue;
    const inner = m[2].trim();
    const args: Record<string, unknown> = {};
    if (inner) {
      const kvArgs = parseKeyValueArgs(inner);
      if (kvArgs) Object.assign(args, kvArgs);
    }
    results.push({
      toolName: tagName,
      args,
      raw: m[0],
      startIndex: m.index,
      endIndex: m.index + m[0].length,
    });
    taken.push([m.index, m.index + m[0].length]);
  }

  // 2d. Unclosed XML: <tool_call>list_directory  or  <tool_call>read_file path="..."
  //     Many models emit <tool_call> without a closing </tool_call> tag.
  XML_TOOL_CALL_UNCLOSED_RE.lastIndex = 0;
  while ((m = XML_TOOL_CALL_UNCLOSED_RE.exec(cleanContent)) !== null) {
    if (overlaps(m.index, m.index + m[0].length)) continue;
    const toolName = m[1];
    if (!KNOWN_TOOL_NAMES.has(toolName)) continue;
    const restArgs = m[2]?.trim() ?? "";
    let args: Record<string, unknown> = {};
    // Try JSON first
    if (restArgs) {
      const jsonArgs = tryJson(restArgs);
      if (jsonArgs) {
        args = jsonArgs;
      } else {
        // Try key="value" pairs
        const kvArgs = parseKeyValueArgs(restArgs);
        if (kvArgs) args = kvArgs;
      }
    }
    results.push({
      toolName,
      args,
      raw: m[0],
      startIndex: m.index,
      endIndex: m.index + m[0].length,
    });
    taken.push([m.index, m.index + m[0].length]);
  }

  // 2e. DSML format: <｜DSML｜tool_calls><｜DSML｜invoke name="tool_name"><｜DSML｜parameter name="x" string="true">val</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜tool_calls>
  DSML_TOOL_CALL_RE.lastIndex = 0;
  while ((m = DSML_TOOL_CALL_RE.exec(cleanContent)) !== null) {
    const toolCallsBlock = m[1] ?? "";
    const blockStart = m.index;
    const blockEnd = m.index + m[0].length;
    if (overlaps(blockStart, blockEnd)) continue;

    let im: RegExpExecArray | null;
    DSML_INVOKE_RE.lastIndex = 0;
    while ((im = DSML_INVOKE_RE.exec(toolCallsBlock)) !== null) {
      const dsmlToolName = im[1];
      const paramsBlock = im[2] ?? "";
      const invokeStart = blockStart + im.index;
      const invokeEnd = blockStart + im.index + im[0].length;
      if (overlaps(invokeStart, invokeEnd)) continue;
      if (!KNOWN_TOOL_NAMES.has(dsmlToolName)) continue;

      const args: Record<string, unknown> = {};
      let pm: RegExpExecArray | null;
      DSML_PARAM_RE.lastIndex = 0;
      while ((pm = DSML_PARAM_RE.exec(paramsBlock)) !== null) {
        const pName = pm[1];
        const pType = pm[2] ?? "";
        const pRawValue = pm[3] ?? "";
        // Try to parse value appropriately based on type hint
        if (pType === "number") {
          const num = Number(pRawValue);
          args[pName] = isNaN(num) ? pRawValue : num;
        } else if (pType === "boolean") {
          args[pName] = pRawValue === "true" || pRawValue === "1";
        } else if (pType === "string" || pRawValue === "") {
          args[pName] = pRawValue;
        } else {
          // No type hint — try JSON.parse, fall back to string
          const parsed = tryJson(pRawValue);
          args[pName] = parsed ?? pRawValue;
        }
      }

      results.push({
        toolName: dsmlToolName,
        args,
        raw: cleanContent.slice(invokeStart, invokeEnd),
        startIndex: invokeStart,
        endIndex: invokeEnd,
      });
      taken.push([invokeStart, invokeEnd]);
    }
    // Mark entire block as taken to prevent inner content from being parsed again
    taken.push([blockStart, blockEnd]);
  }

  // 3. Lenient: any fenced code block whose language tag is a known tool name,
  //    OR whose body begins with `// <tool_name>` / `# <tool_name>` followed by
  //    a JSON object, OR whose body's first token is a known tool name followed
  //    by `key="value"` pairs. This catches the real-world model output where
  //    the model writes ```typescript\n// edit_file\n{...}```, ```bash\nrun_command command="..."\n```,
  //    etc., instead of the canonical ```tool_call format.
  ANY_FENCE_RE.lastIndex = 0;
  while ((m = ANY_FENCE_RE.exec(cleanContent)) !== null) {
    const lang = (m[1] || "").trim();
    const body = (m[2] || "").trim();
    const start = m.index;
    const end = m.index + m[0].length;
    if (overlaps(start, end)) continue;

    let toolName: string | null = null;
    let argsRaw = body;

    // 3a. Language tag is a known tool name.
    if (KNOWN_TOOL_NAMES.has(lang)) {
      toolName = lang;
    } else {
      // 3b. Leading comment names a known tool.
      const cm = LEADING_TOOL_COMMENT_RE.exec(body);
      if (cm && KNOWN_TOOL_NAMES.has(cm[1])) {
        toolName = cm[1];
        argsRaw = cm[2].trim();
      } else {
        // 3c. The body LEADS with a known tool name (e.g.
        //     `edit_file path="..."`, `edit_file(\n  path="..."\n)`,
        //     `run_command(command="...")`). Match the leading identifier only
        //     so trailing "(" or args don't disqualify it.
        const leadMatch = /^([a-zA-Z_][a-zA-Z0-9_]*)/.exec(body);
        if (leadMatch && KNOWN_TOOL_NAMES.has(leadMatch[1])) {
          toolName = leadMatch[1];
          argsRaw = body.slice(leadMatch[0].length).trim();
        }
      }
    }
    if (!toolName) {
      // 3d. JSON with a "command" OR "tool" field naming a tool, with flat args
      //     (e.g. {"tool":"edit_file","path":"...","find":"...","replace":"..."}).
      //     The model sometimes puts args at the top level instead of in "args".
      const asJson = tryJson(body);
      if (asJson && typeof asJson === "object" && !Array.isArray(asJson)) {
        const toolFieldEntries: [string, unknown][] = [
          ["tool", asJson.tool],
          ["name", asJson.name],
          ["tool_name", asJson.tool_name],
          ["toolName", asJson.toolName],
          ["action", asJson.action],
          ["function", asJson.function],
          ["command", asJson.command],
        ];
        const foundEntry = toolFieldEntries.find(
          (entry): entry is [string, string] => typeof entry[1] === "string" && KNOWN_TOOL_NAMES.has(entry[1]),
        );
        if (foundEntry) {
          const [fieldName] = foundEntry;
          toolName = foundEntry[1];
          let extractedArgs: Record<string, unknown>;
          if (asJson.args && typeof asJson.args === "object" && !Array.isArray(asJson.args)) {
            extractedArgs = asJson.args as Record<string, unknown>;
          } else if (asJson.arguments && typeof asJson.arguments === "object" && !Array.isArray(asJson.arguments)) {
            extractedArgs = asJson.arguments as Record<string, unknown>;
          } else {
            const { [fieldName]: _identified, ...rest } = asJson as Record<string, unknown>;
            if ("command" in rest && rest.command === toolName) {
              const { command: _cmd, ...rest2 } = rest;
              extractedArgs = rest2;
            } else {
              extractedArgs = rest;
            }
          }
          results.push({
            toolName,
            args: extractedArgs,
            raw: cleanContent.slice(start, end),
            startIndex: start,
            endIndex: end,
          });
          taken.push([start, end]);
          continue;
        }
      }
    }
    if (!toolName) continue;

    // Parse args: try JSON first, then key="value" / key=value pairs.
    const cleaned = argsRaw.replace(/,\s*$/, "");
    let args = tryJson(cleaned);
    if (!args) {
      args = parseKeyValueArgs(argsRaw);
    }
    if (!args) continue;

    results.push({
      toolName,
      args,
      raw: content.slice(start, end),
      startIndex: start,
      endIndex: end,
    });
    taken.push([start, end]);
  }

  results.sort((a, b) => a.startIndex - b.startIndex);
  return results;
}

export function stripToolCallBlocks(content: string): string {
  let out = content.replace(THINK_TAGS_RE, "");
  out = out.replace(THINK_UNCLOSED_RE, "");
  out = out.replace(THINK_MALFORMED_OPEN_RE, "");
  out = out.replace(THINK_STANDALONE_CLOSE_RE, "");
  out = out.replace(MODEL_SELF_INSTRUCTIONS_RE, "");
  // Strip tool result echoes (final pass — includes unclosed variants since
  // we have the full iterContent here).
  out = stripToolResultEchoesFinal(out);
  out = out.replace(TOOL_CALL_FENCE_RE, "");
  out = out.replace(TOOL_CALL_JSON_RE, "");
  out = out.replace(XML_TOOL_CALL_RE, "");
  out = out.replace(XML_TAG_TOOL_RE, (full, tagName: string) => {
    if (KNOWN_TOOL_NAMES.has(tagName)) return "";
    return full;
  });
  out = out.replace(XML_TOOL_CALL_UNCLOSED_RE, "");
  // Strip self-closing XML tool calls: <list_directory path="./"/>
  out = out.replace(/<([a-zA-Z_][a-zA-Z0-9_]*)\s+[^>]*?\/>/g, (full, tagName: string) => {
    if (KNOWN_TOOL_NAMES.has(tagName)) return "";
    return full;
  });
  out = out.replace(DSML_TOOL_CALL_RE, "");
  // Strip lenient fenced tool blocks (language = tool name, leading tool
  // comment, first token = tool name, or JSON with "command" field).
  out = out.replace(ANY_FENCE_RE, (full, lang: string, body: string) => {
    const l = (lang || "").trim();
    if (KNOWN_TOOL_NAMES.has(l)) return "";
    const b = (body || "").trim();
    const cm = LEADING_TOOL_COMMENT_RE.exec(b);
    if (cm && KNOWN_TOOL_NAMES.has(cm[1])) return "";
    const leadMatch = /^([a-zA-Z_][a-zA-Z0-9_]*)/.exec(b);
    if (leadMatch && KNOWN_TOOL_NAMES.has(leadMatch[1])) return "";
    // JSON with a field naming a tool
    const asJson = tryJson(b);
    if (asJson && typeof asJson === "object") {
      const possibleToolFields = [asJson.tool, asJson.name, asJson.tool_name, asJson.toolName, asJson.action, asJson.function, asJson.command];
      if (possibleToolFields.some((f) => typeof f === "string" && KNOWN_TOOL_NAMES.has(f as string))) return "";
    }
    return full;
  });
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

// The free-tier model sometimes narrates a tool call instead of emitting
// it in the parseable ```tool_call fenced format. detectToolAttempt() looks
// for tell-tale signs — a known tool name followed by `(` or `{`, or a
// fenced code block whose language tag or body leads with a known tool
// name — and the agent loop uses it to give the model ONE chance to retry
// with the correct format (only on iter 0, only once per executeChat run).

export const escapeRegex = (s: string): string =>
  s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function detectToolAttempt(content: string): boolean {
  if (!content) return false;
  const clean = content.replace(THINK_TAGS_RE, "").replace(THINK_UNCLOSED_RE, "").replace(THINK_STANDALONE_CLOSE_RE, "").replace(THINK_MALFORMED_OPEN_RE, "");
  // Pattern 1 & 2: a known tool name followed by `(` or `{` (with optional
  // whitespace) anywhere in the response. Catches both `edit_file(\n  ...`
  // and `edit_file { ... }` styles.
  for (const name of KNOWN_TOOL_NAMES) {
    const re = new RegExp(`\\b${escapeRegex(name)}\\s*[\\(\\{]`);
    if (re.test(clean)) return true;
  }
  // Pattern 3: a fenced code block whose language tag is a known tool name.
  ANY_FENCE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ANY_FENCE_RE.exec(clean)) !== null) {
    const lang = (m[1] || "").trim();
    if (KNOWN_TOOL_NAMES.has(lang)) return true;
  }
  // Pattern 4: Narration of unexecuted action intent (e.g. "I'll start by creating", "currently executing the refactor", "I will create")
  const narrationRegex = /(?:currently executing|start by creating|will create|going to edit|will refactor|will update you as soon as|start by refactoring|creating the directory|executing the refactor)/i;
  if (narrationRegex.test(clean)) return true;

  return false;
}

export const TOOL_NUDGE_MESSAGE = `Note: Your previous response did not use the required tool_call format. To call a tool, emit a fenced block EXACTLY in this format:

\`\`\`tool_call
{"tool":"<name>","args":{...}}
\`\`\`

Please retry your last action using the correct format.`;
