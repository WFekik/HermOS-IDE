"use client";

import * as React from "react";
import { cn } from "@/lib/utils";

export interface AnsiSegment {
  text: string;
  fgClass?: string;
  bgClass?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

const FG_CLASSES: Record<number, string> = {
  30: "text-zinc-900 dark:text-zinc-400",
  31: "text-red-600 dark:text-red-400",
  32: "text-emerald-600 dark:text-emerald-400",
  33: "text-amber-600 dark:text-amber-400",
  34: "text-blue-600 dark:text-blue-400",
  35: "text-purple-600 dark:text-purple-400",
  36: "text-cyan-600 dark:text-cyan-400",
  37: "text-zinc-700 dark:text-zinc-200",
  90: "text-zinc-500 dark:text-zinc-500",
  91: "text-red-500 dark:text-red-300",
  92: "text-emerald-500 dark:text-emerald-300",
  93: "text-amber-500 dark:text-amber-300",
  94: "text-blue-500 dark:text-blue-300",
  95: "text-purple-500 dark:text-purple-300",
  96: "text-cyan-500 dark:text-cyan-300",
  97: "text-zinc-950 dark:text-white",
};

const BG_CLASSES: Record<number, string> = {
  40: "bg-zinc-900/20",
  41: "bg-red-500/20",
  42: "bg-emerald-500/20",
  43: "bg-amber-500/20",
  44: "bg-blue-500/20",
  45: "bg-purple-500/20",
  46: "bg-cyan-500/20",
  47: "bg-zinc-400/20",
  100: "bg-zinc-500/25",
  101: "bg-red-400/25",
  102: "bg-emerald-400/25",
  103: "bg-amber-400/25",
  104: "bg-blue-400/25",
  105: "bg-purple-400/25",
  106: "bg-cyan-400/25",
  107: "bg-white/25",
};

// Matches ANSI CSI sequences (SGR + non-SGR control codes) and OSC sequences
const ANSI_TOKEN_RE =
  /\x1b\[([0-9;]*)([A-Za-z])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

export function parseAnsiSegments(input: string): AnsiSegment[] {
  if (!input) return [];
  const out: AnsiSegment[] = [];
  let fgClass: string | undefined;
  let bgClass: string | undefined;
  let bold = false;
  let dim = false;
  let italic = false;
  let underline = false;
  let lastIndex = 0;

  ANSI_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ANSI_TOKEN_RE.exec(input)) !== null) {
    if (match.index > lastIndex) {
      out.push({
        text: input.slice(lastIndex, match.index),
        fgClass,
        bgClass,
        bold,
        dim,
        italic,
        underline,
      });
    }
    lastIndex = ANSI_TOKEN_RE.lastIndex;

    if (match[2] === "m") {
      const rawParams = match[1];
      const codes =
        rawParams === ""
          ? [0]
          : rawParams.split(";").map((c) => Number.parseInt(c, 10));
      for (const code of codes) {
        if (!Number.isFinite(code) || code === 0) {
          fgClass = undefined;
          bgClass = undefined;
          bold = false;
          dim = false;
          italic = false;
          underline = false;
        } else if (code === 1) bold = true;
        else if (code === 2) dim = true;
        else if (code === 3) italic = true;
        else if (code === 4) underline = true;
        else if (code === 22) {
          bold = false;
          dim = false;
        } else if (code === 23) italic = false;
        else if (code === 24) underline = false;
        else if (code === 39) fgClass = undefined;
        else if (code === 49) bgClass = undefined;
        else if (FG_CLASSES[code]) fgClass = FG_CLASSES[code];
        else if (BG_CLASSES[code]) bgClass = BG_CLASSES[code];
      }
    }
  }

  if (lastIndex < input.length) {
    out.push({
      text: input.slice(lastIndex),
      fgClass,
      bgClass,
      bold,
      dim,
      italic,
      underline,
    });
  }

  return out;
}

export function AnsiText({ text }: { text: string }) {
  const segments = React.useMemo(() => parseAnsiSegments(text), [text]);
  if (segments.length === 0) return null;
  if (
    segments.length === 1 &&
    !segments[0].fgClass &&
    !segments[0].bgClass &&
    !segments[0].bold &&
    !segments[0].dim &&
    !segments[0].italic &&
    !segments[0].underline
  ) {
    return <>{segments[0].text}</>;
  }
  return (
    <>
      {segments.map((seg, i) => (
        <span
          key={i}
          className={cn(
            seg.fgClass,
            seg.bgClass,
            seg.bold && "font-semibold",
            seg.dim && "opacity-70",
            seg.italic && "italic",
            seg.underline && "underline",
          )}
        >
          {seg.text}
        </span>
      ))}
    </>
  );
}
