"use client";

import { SyntaxHighlighter, oneDark, oneLight, normalizePrismLanguage } from "@/lib/prism";

interface CodeBlockPrismProps {
  language: string;
  isDark: boolean;
  wrap: boolean;
  isTree: boolean;
  showLineNumbers: boolean;
  value: string;
}

export function CodeBlockPrism({
  language,
  isDark,
  wrap,
  isTree,
  showLineNumbers,
  value,
}: CodeBlockPrismProps) {
  return (
    <SyntaxHighlighter
      language={normalizePrismLanguage(isTree ? "text" : language)}
      style={isDark ? oneDark : oneLight}
      customStyle={{
        margin: 0,
        padding: "0.875rem 1rem",
        background: "transparent",
        fontSize: "13px",
        lineHeight: "1.55",
        whiteSpace: isTree || !wrap ? "pre" : undefined,
      }}
      codeTagProps={{
        style: {
          fontFamily: "var(--font-mono)",
          whiteSpace: isTree || !wrap ? "pre" : undefined,
        },
      }}
      wrapLongLines={wrap && !isTree}
      showLineNumbers={showLineNumbers}
      lineNumberStyle={{
        minWidth: "2.25rem",
        paddingRight: "0.75rem",
        marginRight: "0.75rem",
        userSelect: "none",
        color: "var(--muted-foreground)",
        opacity: 0.55,
        textAlign: "right",
        fontVariantNumeric: "tabular-nums",
        fontFamily: "var(--font-mono)",
      }}
    >
      {value}
    </SyntaxHighlighter>
  );
}
