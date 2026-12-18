"use client";

/**
 * Shared PrismLight highlighter — single source of truth for syntax highlighting.
 * Full `Prism` bundles ~280 languages; PrismLight registers the ~28 languages
 * this IDE actually edits/views (see REGISTERED_LANGUAGES, pinned by
 * src/lib/prism.test.ts). Add languages here only.
 */
import { PrismLight as SyntaxHighlighter } from "react-syntax-highlighter";
import { oneDark, oneLight } from "react-syntax-highlighter/dist/esm/styles/prism";
import { refractor } from "refractor/core";
import type { Root, RootContent } from "hast";
import ts from "react-syntax-highlighter/dist/esm/languages/prism/typescript";
import tsx from "react-syntax-highlighter/dist/esm/languages/prism/tsx";
import js from "react-syntax-highlighter/dist/esm/languages/prism/javascript";
import jsx from "react-syntax-highlighter/dist/esm/languages/prism/jsx";
import bash from "react-syntax-highlighter/dist/esm/languages/prism/bash";
import json from "react-syntax-highlighter/dist/esm/languages/prism/json";
import markdown from "react-syntax-highlighter/dist/esm/languages/prism/markdown";
import python from "react-syntax-highlighter/dist/esm/languages/prism/python";
import yaml from "react-syntax-highlighter/dist/esm/languages/prism/yaml";
import css from "react-syntax-highlighter/dist/esm/languages/prism/css";
import markup from "react-syntax-highlighter/dist/esm/languages/prism/markup";
import rust from "react-syntax-highlighter/dist/esm/languages/prism/rust";
import go from "react-syntax-highlighter/dist/esm/languages/prism/go";
import java from "react-syntax-highlighter/dist/esm/languages/prism/java";
import c from "react-syntax-highlighter/dist/esm/languages/prism/c";
import cpp from "react-syntax-highlighter/dist/esm/languages/prism/cpp";
import csharp from "react-syntax-highlighter/dist/esm/languages/prism/csharp";
import php from "react-syntax-highlighter/dist/esm/languages/prism/php";
import ruby from "react-syntax-highlighter/dist/esm/languages/prism/ruby";
import swift from "react-syntax-highlighter/dist/esm/languages/prism/swift";
import kotlin from "react-syntax-highlighter/dist/esm/languages/prism/kotlin";
import toml from "react-syntax-highlighter/dist/esm/languages/prism/toml";
import docker from "react-syntax-highlighter/dist/esm/languages/prism/docker";
import sql from "react-syntax-highlighter/dist/esm/languages/prism/sql";
import powershell from "react-syntax-highlighter/dist/esm/languages/prism/powershell";
import ini from "react-syntax-highlighter/dist/esm/languages/prism/ini";
import lua from "react-syntax-highlighter/dist/esm/languages/prism/lua";
import batch from "react-syntax-highlighter/dist/esm/languages/prism/batch";

SyntaxHighlighter.registerLanguage("typescript", ts);
SyntaxHighlighter.registerLanguage("tsx", tsx);
SyntaxHighlighter.registerLanguage("javascript", js);
SyntaxHighlighter.registerLanguage("jsx", jsx);
SyntaxHighlighter.registerLanguage("bash", bash);
SyntaxHighlighter.registerLanguage("json", json);
SyntaxHighlighter.registerLanguage("markdown", markdown);
SyntaxHighlighter.registerLanguage("python", python);
SyntaxHighlighter.registerLanguage("yaml", yaml);
SyntaxHighlighter.registerLanguage("css", css);
SyntaxHighlighter.registerLanguage("markup", markup);
SyntaxHighlighter.registerLanguage("rust", rust);
SyntaxHighlighter.registerLanguage("go", go);
SyntaxHighlighter.registerLanguage("java", java);
SyntaxHighlighter.registerLanguage("c", c);
SyntaxHighlighter.registerLanguage("cpp", cpp);
SyntaxHighlighter.registerLanguage("csharp", csharp);
SyntaxHighlighter.registerLanguage("php", php);
SyntaxHighlighter.registerLanguage("ruby", ruby);
SyntaxHighlighter.registerLanguage("swift", swift);
SyntaxHighlighter.registerLanguage("kotlin", kotlin);
SyntaxHighlighter.registerLanguage("toml", toml);
SyntaxHighlighter.registerLanguage("docker", docker);
SyntaxHighlighter.registerLanguage("sql", sql);
SyntaxHighlighter.registerLanguage("powershell", powershell);
SyntaxHighlighter.registerLanguage("ini", ini);
SyntaxHighlighter.registerLanguage("lua", lua);
SyntaxHighlighter.registerLanguage("batch", batch);

/** Every language PrismLight knows (registration above). Pinned by prism.test.ts. */
export const REGISTERED_LANGUAGES = [
  "typescript", "tsx", "javascript", "jsx", "bash", "batch", "json", "markdown",
  "python", "yaml", "css", "markup", "rust", "go", "java", "c", "cpp",
  "csharp", "php", "ruby", "swift", "kotlin", "toml", "docker", "sql",
  "powershell", "ini", "lua",
] as const;

const ALIASES: Record<string, string> = {
  ts: "typescript",
  js: "javascript",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  yml: "yaml",
  md: "markdown",
  html: "markup",
  xml: "markup",
  h: "c",
  hpp: "cpp",
  "c++": "cpp",
  "c#": "csharp",
  cs: "csharp",
  ps1: "powershell",
  pwsh: "powershell",
  cmd: "batch",
  bat: "batch",
  dockerfile: "docker",
  containerfile: "docker",
  text: "text",
  tree: "text",
};

/** Normalize arbitrary language tags to a registered PrismLight language. Unknown → text (plain, never crashes). */
export function normalizePrismLanguage(raw: string | undefined): string {
  const lang = (raw || "text").toLowerCase().trim();
  if (ALIASES[lang]) return ALIASES[lang];
  if ((REGISTERED_LANGUAGES as readonly string[]).includes(lang)) return lang;
  return "text";
}

export { SyntaxHighlighter, oneDark, oneLight };

export interface PrismLineToken {
  text: string;
  color?: string;
}

export type PrismLine = PrismLineToken[];

type PrismStyleSheet = Record<string, { color?: string } | undefined>;

function plainLines(code: string): PrismLine[] {
  return code.split("\n").map((line) => (line ? [{ text: line }] : []));
}

/**
 * Tokenizes code into per-line colored runs without building a React tree.
 * Used by the editor to render only visible rows; tokens stay stable while
 * scrolling so scroll frames never trigger Prism or syntax DOM rebuilds.
 */
export function tokenizePrismLines(
  code: string,
  language: string,
  isDark: boolean,
): PrismLine[] {
  if (!language || language === "text" || !code) return plainLines(code);

  let root: Root;
  try {
    root = refractor.highlight(code, language);
  } catch {
    return plainLines(code);
  }

  const style = (isDark ? oneDark : oneLight) as PrismStyleSheet;
  const lines: PrismLine[] = [[]];

  const appendText = (text: string, color?: string) => {
    const parts = text.split("\n");
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) lines.push([]);
      const part = parts[i];
      if (!part) continue;
      const current = lines[lines.length - 1];
      const previous = current[current.length - 1];
      if (previous && previous.color === color) {
        previous.text += part;
      } else {
        current.push({ text: part, color });
      }
    }
  };

  const walk = (node: Root | RootContent, inheritedColor?: string) => {
    if (node.type === "text") {
      appendText(node.value, inheritedColor);
      return;
    }
    if (node.type !== "element") return;
    const rawClass: unknown = node.properties?.className;
    const classes = Array.isArray(rawClass)
      ? rawClass.filter((c): c is string => typeof c === "string")
      : typeof rawClass === "string"
        ? rawClass.split(/\s+/)
        : [];
    let color = inheritedColor;
    for (const cls of classes) {
      if (cls === "token") continue;
      if (Object.prototype.hasOwnProperty.call(style, cls)) {
        const tokenColor = style[cls]?.color;
        if (tokenColor) color = tokenColor;
      }
    }
    for (const child of node.children) walk(child, color);
  };

  for (const child of root.children) walk(child);

  const expectedLines = code.split("\n").length;
  if (lines.length < expectedLines) {
    while (lines.length < expectedLines) lines.push([]);
  } else if (lines.length > expectedLines) {
    lines.length = expectedLines;
  }
  return lines;
}
