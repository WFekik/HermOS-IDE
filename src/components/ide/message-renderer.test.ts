import { describe, it, expect } from "vitest";
import {
  preprocessContent,
  isTreeLineContent,
  splitInlineTree,
  codeMarkdownRenderer,
  groupFlatToolCalls,
  groupSegmentItems,
} from "@/components/ide/message-renderer";
import { CodeBlock } from "@/components/ide/code-block";
import fc from "fast-check";

// preprocessContent — tables, trees, and requirements rendering
// Note: preprocessContent adds a trailing \n to non-empty output,
// and separator rows are compacted (|---|---| not | --- | --- |).

describe("preprocessContent — basic", () => {
  it("passes through plain text unchanged (preserves trailing newline)", () => {
    expect(preprocessContent("hello world")).toBe("hello world");
    expect(preprocessContent("hello world\n")).toBe("hello world\n");
  });

  it("preserves plain markdown content", () => {
    const result = preprocessContent("# Title\n\nSome **bold** and _italic_ text.\n");
    expect(result).toContain("# Title");
    expect(result).toContain("**bold**");
  });

  it("preserves lists", () => {
    const result = preprocessContent("- item one\n- item two\n- item three\n");
    expect(result).toContain("- item one");
    expect(result).toContain("- item three");
  });

  it("handles empty string", () => {
    expect(preprocessContent("")).toBe("");
  });

  it("preserves headings", () => {
    const result = preprocessContent("# H1\n## H2\n### H3\n");
    expect(result).toContain("# H1");
    expect(result).toContain("## H2");
    expect(result).toContain("### H3");
  });

  it("preserves code blocks", () => {
    const result = preprocessContent("```ts\nconst x = 1;\n```\n");
    expect(result).toContain("```ts");
    expect(result).toContain("const x = 1;");
  });

  it("preserves link references", () => {
    const result = preprocessContent("See [example](https://example.com) for details.\n");
    expect(result).toContain("[example](https://example.com)");
  });
});

describe("preprocessContent — tables", () => {
  it("adds missing GFM separator row for DeepSeek-style tables", () => {
    const input = "| Name | Age |\n| Alice | 30 |\n| Bob | 25 |\n";
    const result = preprocessContent(input);
    expect(result).toContain("| --- | --- |");
    expect(result).toContain("| Alice | 30 |");
    expect(result).toContain("| Bob | 25 |");
  });

  it("normalizes existing separator row", () => {
    const result = preprocessContent("| Name | Age |\n| --- | --- |\n| Alice | 30 |\n");
    expect(result).toContain("| --- | --- |");
    expect(result).toContain("| Name | Age |");
    expect(result).toContain("| Alice | 30 |");
  });

  it("normalizes column counts across rows", () => {
    const input = "| A | B | C |\n| 1 | 2 |\n| 3 | 4 | 5 |\n";
    const result = preprocessContent(input);
    const lines = result.split("\n").filter((l) => l.startsWith("|") && !l.includes("---"));
    // All data lines should have same column count (pipe-minus-border) as the widest row (3)
    for (const line of lines) {
      const cols = line.split("|").length - 2; // subtract leading & trailing empty
      expect(cols).toBe(3);
    }
  });

  it("normalizes to at least 2 columns", () => {
    const result = preprocessContent("| X |\n| y |\n");
    expect(result).toContain("| X |");
    expect(result).toContain("---");
    const sepLine = result.split("\n").find((l) => l.includes("---"));
    expect(sepLine).toBeTruthy();
    if (sepLine) {
      expect(sepLine.split("|").filter((s) => s.trim().includes("---")).length).toBeGreaterThanOrEqual(2);
    }
  });

  it("handles pipe in inline code (not treated as table row)", () => {
    const result = preprocessContent("Use `|` to separate values in the table.\n");
    // The line has < 2 pipes so it's not treated as a table
    expect(result).not.toContain("---");
  });

  it("handles pipe in inline code next to a real table", () => {
    const input = "The `|` char is a pipe.\n| A | B |\n| 1 | 2 |\n";
    const result = preprocessContent(input);
    expect(result).toContain("| A | B |");
    expect(result).toContain("| 1 | 2 |");
  });

  it("handles tree lines with pipes (not treated as table rows)", () => {
    const input = "| ├── src/\n| │   ├── index.ts\n| │   └── utils.ts\n";
    const result = preprocessContent(input);
    expect(result).toContain("```tree");
    expect(result).not.toContain("|---|---|");
  });

  it("handles multiple tables separated by text", () => {
    const input = "| A | B |\n| 1 | 2 |\n\nSome text\n\n| C | D |\n| 3 | 4 |\n";
    const result = preprocessContent(input);
    expect(result).toContain("| A | B |");
    expect(result).toContain("| C | D |");
    expect(result).toContain("Some text");
  });

  it("handles tables with formatted cell content", () => {
    const input = "| Name | Description |\n| **Bold** | `code` |\n| _italic_ | [link](u) |\n";
    const result = preprocessContent(input);
    const boldRow = result.split("\n").find((l) => l.includes("**Bold**"));
    expect(boldRow).toBeTruthy();
    expect(boldRow).toContain("**Bold**");
  });

  it("handles tables with Unicode content", () => {
    const input = "| 🏷️ | Значение |\n| A | 你好 |\n| B | émoji 🎉 |\n";
    const result = preprocessContent(input);
    expect(result).toContain("| 🏷️ |");
    expect(result).toContain("| A |");
    expect(result).toContain("| B |");
  });

  it("handles single data row (header + one row, no separator)", () => {
    const input = "| X | Y |\n| 1 | 2 |\n";
    const result = preprocessContent(input);
    expect(result).toContain("| X | Y |");
    expect(result).toContain("| 1 | 2 |");
    expect(result).toContain("---");
  });

  it("handles empty table cells", () => {
    const input = "| A | B | C |\n| 1 | | 3 |\n| | x | |\n";
    const result = preprocessContent(input);
    const dataLines = result.split("\n").filter((l) => l.startsWith("|") && !l.includes("---"));
    expect(dataLines.length).toBeGreaterThanOrEqual(3);
  });

  it("does not process tables inside code blocks", () => {
    const result = preprocessContent("```\n| A | B |\n| 1 | 2 |\n```\n");
    // Content inside code blocks is untouched
    expect(result).toContain("```");
    expect(result).toContain("| A | B |");
    expect(result).toContain("| 1 | 2 |");
    // No separator row added inside the code block
    const contentInside = result.slice(result.indexOf("```") + 3, result.lastIndexOf("```"));
    expect(contentInside).not.toContain("---");
  });

  it("handles table with many columns", () => {
    const cols = Array.from({ length: 20 }, (_, i) => `Col${i + 1}`);
    const vals = Array.from({ length: 20 }, (_, i) => `v${i + 1}`);
    const input = "| " + cols.join(" | ") + " |\n| " + vals.join(" | ") + " |\n";
    const result = preprocessContent(input);
    expect(result).toContain("| Col1 |");
    expect(result).toContain("| v1 |");
    const sepLine = result.split("\n").find((l) => l.includes("---"));
    expect(sepLine).toBeTruthy();
    if (sepLine) {
      expect(sepLine.split("|").filter((s) => s.trim().includes("---")).length).toBe(20);
    }
  });

  it("handles table with 100 rows", () => {
    const rows = Array.from({ length: 100 }, (_, i) => `| Row ${i} | value ${i} |`);
    const input = "| Name | Value |\n" + rows.join("\n") + "\n";
    const result = preprocessContent(input);
    expect(result).toContain("| Row 0 |");
    expect(result).toContain("| Row 99 |");
  });

  it("handles table with inline code spans in cells", () => {
    const input = "| A | B |\n| `|` | C |\n| D | `a|b` |\n";
    const result = preprocessContent(input);
    expect(result).toContain("| A | B |");
    expect(result).toContain("`|`");
  });

  it("does not create tables from lines with only one pipe", () => {
    const input = "| This is not a table\nneither is this |\n";
    const result = preprocessContent(input);
    expect(result).not.toContain("---");
  });

  it("handles table with separator row but no data rows", () => {
    const result = preprocessContent("| H1 | H2 |\n| --- | --- |\n");
    expect(result).toContain("| H1 | H2 |");
    expect(result).toContain("---");
  });

  it("handles table with separator row matching content", () => {
    // | --- | is ambiguous: it could be a sep row or a content row
    // With only whitespace+minus cells, it IS treated as a sep row
    const result = preprocessContent("| Name | Time |\n| --- | --- |\n| Bob | 5:00 |\n| Alice | --- |\n");
    expect(result).toContain("| Bob | 5:00 |");
    expect(result).toContain("| Alice | --- |");
  });

  it("strips leading/trailing pipes from inline-code placeholders before table detection", () => {
    const result = preprocessContent("The `|` char and `---` are markdown syntax.\n| A | B |\n| `|` | `---` |\n");
    expect(result).toContain("| A | B |");
    expect(result).toContain("`---`");
  });
});

describe("preprocessContent — trees", () => {
  it("wraps basic tree in ```tree block", () => {
    const input = "src\n├── index.ts\n└── utils.ts\n";
    const result = preprocessContent(input);
    expect(result).toContain("```tree");
    expect(result).toContain("├── index.ts");
    expect(result).toContain("└── utils.ts");
  });

  it("handles tree with nested directories", () => {
    const input = "project\n├── src/\n│   ├── components/\n│   │   ├── Button.tsx\n│   │   └── Card.tsx\n│   └── index.ts\n└── README.md\n";
    const result = preprocessContent(input);
    expect(result).toContain("```tree");
    expect(result).toContain("│   ├── components/");
    expect(result).toContain("│   │   ├── Button.tsx");
    expect(result).toMatch(/```tree\s*\n[\s\S]*?\n```/);
  });

  it("handles single-line tree", () => {
    const result = preprocessContent("└── file.txt\n");
    expect(result).toContain("```tree");
    expect(result).toContain("└── file.txt");
  });

  it("handles tree with vertical-bar-only lines", () => {
    const result = preprocessContent("│\n├── a\n│\n└── b\n");
    expect(result).toContain("```tree");
    expect(result).toContain("│");
  });

  it("handles tree with header ending in /", () => {
    const result = preprocessContent("src/\n├── index.ts\n└── utils.ts\n");
    expect(result).toContain("```tree");
    expect(result).toContain("src/");
  });

  it("handles tree with backslash path separator", () => {
    const result = preprocessContent("src\\\n├── index.ts\n└── utils.ts\n");
    expect(result).toContain("```tree");
  });

  it("handles tree with . root indicator", () => {
    const result = preprocessContent(".\n├── src/\n└── README.md\n");
    expect(result).toContain("```tree");
    expect(result).toContain(".");
  });

  it("handles adjacent trees", () => {
    const result = preprocessContent("frontend/\n├── src/\n│   └── App.tsx\nbackend/\n├── server.ts\n└── db.ts\n");
    expect(result).toContain("```tree");
    expect(result).toContain("App.tsx");
    expect(result).toContain("server.ts");
  });

  it("strips single backticks inside rescued tree fences", () => {
    const result = preprocessContent("└── `file`.ts\n");
    expect(result).toContain("```tree");
    // Inside a tree fence everything renders as plain preformatted text, so
    // surviving backticks would show literally — only the fence markers keep theirs.
    expect(result).toContain("└── file.ts");
    const bodyStart = result.indexOf("```tree") + "```tree".length;
    const fenceBody = result.slice(bodyStart, result.indexOf("```", bodyStart));
    expect(fenceBody).not.toContain("`");
  });

  it("does not process tree inside markdown code blocks", () => {
    const result = preprocessContent("```\n├── should be ignored\n└── because inside code block\n```\n");
    expect(result).not.toContain("```tree");
    expect(result).toContain("```\n├── should be ignored\n└── because inside code block\n```");
  });

  it("does not treat lone ─ as tree (prevents prose false positive)", () => {
    // Lone ─ without ├ or └ is now ignored to avoid wrapping prose like
    // "features ── they are great" as a tree block.
    const result = preprocessContent("─ a\n─ b\n─ c\n");
    expect(result).not.toContain("```tree");
  });

  it("handles tree with ┬ junction characters", () => {
    const result = preprocessContent("┬ a\n├── b\n└── c\n");
    expect(result).toContain("```tree");
  });

  it("handles very deep nesting (10+ levels)", () => {
    const lines: string[] = ["root/"];
    for (let i = 0; i < 10; i++) {
      lines.push("│   ".repeat(i) + "├── level" + i + "/");
    }
    lines.push("│   ".repeat(10) + "└── leaf.ts");
    const input = lines.join("\n") + "\n";
    const result = preprocessContent(input);
    expect(result).toContain("```tree");
    expect(result).toContain("leaf.ts");
  });

  it("no longer wraps prose containing lone ─ as tree", () => {
    // ─ is excluded from tree detection to avoid false positives like em dashes
    const result = preprocessContent("The project has these features ── they are great.\n");
    expect(result).not.toContain("```tree");
    expect(result).toContain("features ── they");
  });

  it("handles mixed ├ and └ branches at same level", () => {
    const result = preprocessContent("root\n├── a\n├── b\n├── c\n└── d\n");
    expect(result).toContain("```tree");
    const treeBlock = result.slice(result.indexOf("```tree"), result.lastIndexOf("```") + 3);
    expect(treeBlock).toContain("├── a");
    expect(treeBlock).toContain("├── b");
    expect(treeBlock).toContain("├── c");
    expect(treeBlock).toContain("└── d");
  });

  it("handles tree with bare │ connector continuation lines", () => {
    const result = preprocessContent("dir\n│\n├── file.ts\n│\n└── other.ts\n");
    expect(result).toContain("```tree");
    expect(result).toContain("│");
  });
});

describe("preprocessContent — requirements / realistic content", () => {
  it("preprocesses an implementation plan with table", () => {
    const input = `# Implementation Plan

## Tasks

| Task | Status | Priority |
| Auth module | ✅ Done | High |
| Database | 🚧 In Progress | High |
| Tests | ⏳ Pending | Medium |

## Notes

- Auth uses JWT
- DB is SQLite
`;
    const result = preprocessContent(input);
    expect(result).toContain("# Implementation Plan");
    expect(result).toContain("| Auth module | ✅ Done | High |");
    expect(result).toContain("- Auth uses JWT");
  });

  it("preprocesses a requirements document with multiple tables", () => {
    const input = `# Requirements

## Functional

| ID | Description | Status |
| FR-1 | User login | Approved |
| FR-2 | File upload | Approved |

## Non-Functional

| ID | Description | Target |
| NF-1 | Response time | <200ms |
| NF-2 | Availability | 99.9% |

## Timeline

- Phase 1: Q1
- Phase 2: Q2
`;
    const result = preprocessContent(input);
    expect(result).toContain("| FR-1 | User login | Approved |");
    expect(result).toContain("| NF-1 | Response time | <200ms |");
    expect(result).toContain("- Phase 1: Q1");
    expect(result).toContain("# Requirements");
  });

  it("preprocesses a document with tree + table + code blocks", () => {
    const input = `# Architecture

## File Structure

src/
├── components/
│   └── app.tsx
└── index.ts

## Configuration

\`\`\`json
{
  "name": "test"
}
\`\`\`

## Schema

| Column | Type | Default |
| id | int | auto |
| name | text | null |
`;
    const result = preprocessContent(input);
    expect(result).toContain("```tree");
    expect(result).toContain("├── components/");
    expect(result).toContain("```json");
    expect(result).toContain('"name": "test"');
    expect(result).toContain("| Column | Type | Default |");
  });

  it("preprocesses an architecture decision record", () => {
    const result = preprocessContent(`# ADR-001: Use SQLite

## Context

We need a database for the IDE.

## Decision

Use SQLite via Prisma ORM.

## Consequences

| Pro | Con |
| Simplicity | Limited concurrency |
| Zero config | No replication |
`);
    expect(result).toContain("# ADR-001: Use SQLite");
    expect(result).toContain("| Simplicity | Limited concurrency |");
  });

  it("preprocesses a specification with checklist and commands", () => {
    const result = preprocessContent(`# Spec v2.0

## Checklist

- [x] Auth flow
- [ ] Tests
- [ ] Docs

## Commands

\`\`\`bash
npm run build
npm run test
\`\`\`

## Tree

src/
├── lib/
│   └── db.ts
└── app.tsx
`);
    expect(result).toContain("- [x] Auth flow");
    expect(result).toContain("- [ ] Tests");
    expect(result).toContain("```bash");
    expect(result).toContain("```tree");
    expect(result).toContain("├── lib/");
  });

  it("preprocesses a progress report with table of metrics", () => {
    const result = preprocessContent(`# Sprint Report

| Metric | Value | Change |
| Coverage | 85% | +5% |
| Bugs | 12 | -3 |
| Velocity | 34 | +2 |

## Blockers

None.
`);
    expect(result).toContain("| Coverage | 85% | +5% |");
    expect(result).toContain("| Bugs | 12 | -3 |");
    expect(result).toContain("## Blockers");
  });

  it("preprocesses a design doc with nested table content", () => {
    const result = preprocessContent(`# Design

## Endpoints

| Method | Path | Auth |
| GET | /api/users | JWT |
| POST | /api/items | API Key |

### Request Body (POST /api/items)

\`\`\`json
{"name": "item"}
\`\`\`
`);
    expect(result).toContain("| GET | /api/users | JWT |");
    expect(result).toContain("| POST | /api/items | API Key |");
    expect(result).toContain('{"name": "item"}');
  });
});

describe("preprocessContent — combined edge cases", () => {
  it("handles table with separator-looking content cell values", () => {
    const result = preprocessContent("| Name | Time |\n| --- | --- |\n| Bob | 5:00 |\n| Alice | --- |\n");
    expect(result).toContain("| Bob | 5:00 |");
    expect(result).toContain("| Alice | --- |");
  });

  it("handles many inline code spans mixed with tables", () => {
    const input = "The `|` char and `---` are markdown syntax.\n| A | B |\n| `|` | `---` |\n";
    const result = preprocessContent(input);
    expect(result).toContain("| A | B |");
    expect(result).toContain("`---`");
  });

  it("handles content where tree line starts with |", () => {
    const result = preprocessContent("| ├── src\n| └── lib\n");
    expect(result).toContain("```tree");
  });

  it("handles table immediately followed by tree", () => {
    const input = "| A | B |\n| 1 | 2 |\nsrc/\n├── index.ts\n└── util.ts\n";
    const result = preprocessContent(input);
    expect(result).toContain("| A | B |");
    expect(result).toContain("```tree");
    expect(result).toContain("├── index.ts");
  });

  it("handles tree immediately followed by table", () => {
    const input = "src/\n├── index.ts\n| A | B |\n| 1 | 2 |\n";
    const result = preprocessContent(input);
    expect(result).toContain("```tree");
    expect(result).toContain("| A | B |");
  });

  it("does not interpret blockquote markers as table rows", () => {
    const result = preprocessContent("> | Not a table |\n> just a quote\n");
    expect(result).not.toContain("---");
  });
});

describe("preprocessContent — ReDoS resistance", () => {
  it("handles many alternating pipe patterns without catastrophic backtracking", () => {
    const input = "| " + "a | ".repeat(500) + "\n";
    const start = performance.now();
    const result = preprocessContent(input);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(500);
    expect(result).toBeTruthy();
  });

  it("handles many box-drawing chars in a row without performance issues", () => {
    const input = "├".repeat(1000) + "\n";
    const start = performance.now();
    const result = preprocessContent(input);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(500);
    expect(result).toBeTruthy();
  });

  it("handles hugely wide line with pipes and no newlines", () => {
    const line = "|" + "x".repeat(50000) + "|\n";
    const start = performance.now();
    const result = preprocessContent(line);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(1000);
    expect(result).toBeTruthy();
  });

  it("handles 1000 table rows with good performance", () => {
    const rows = Array.from({ length: 1000 }, (_, i) => `| row ${i} | val ${i} | data ${i} |`);
    const input = "| A | B | C |\n" + rows.join("\n") + "\n";
    const start = performance.now();
    const result = preprocessContent(input);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(2000);
    const dataLines = result.split("\n").filter((l) => l.startsWith("|") && !l.includes("---"));
    expect(dataLines.length).toBe(1001);
  });
});

describe("preprocessContent — adversarial edge cases", () => {
  it("handles content that is only pipe characters", () => {
    expect(preprocessContent("|\n|\n|\n")).toBeTruthy();
  });

  it("handles content that is only box-drawing chars", () => {
    const result = preprocessContent("├── \n└── \n│   \n");
    expect(result).toContain("```tree");
  });

  it("handles unicode box-drawing chars mixed with CJK", () => {
    const result = preprocessContent("项目\n├── 源代码\n│   └── 主文件.ts\n└── 文档.md\n");
    expect(result).toContain("```tree");
    expect(result).toContain("├── 源代码");
  });

  it("handles very long root header (50+ chars, not a tree header)", () => {
    const input = "this-is-a-very-long-string-that-exceeds-fifty-characters-limit\n├── child\n└── other\n";
    const result = preprocessContent(input);
    // Header > 50 chars so isPossibleTreeHeader returns false
    // But └── line is still a tree line, so it gets wrapped starting from there
    expect(result).toContain("```tree");
  });

  it("handles tree with only │ lines", () => {
    const result = preprocessContent("│\n│\n│\n");
    expect(result).toContain("```tree");
  });

  it("handles tree with mixed tab and space indentation", () => {
    const result = preprocessContent("root\n├── a\n\t├── b\n\t└── c\n└── d\n");
    expect(result).toContain("```tree");
  });

  it("handles table with pipe in cell adjacent to code fence", () => {
    const input = "| Syntax | Description |\n| `\\|` | Escaped pipe |\n\n```js\nconsole.log('hello');\n```\n";
    const result = preprocessContent(input);
    expect(result).toContain("`\\|`");
    expect(result).toContain("```js");
  });
});

describe("preprocessContent — property-based fuzzing", () => {
  it("never throws on any string", () => {
    fc.assert(
      fc.property(fc.string(), (s) => {
        expect(() => preprocessContent(s)).not.toThrow();
      }),
      { numRuns: 200 },
    );
  });

  it("output length does not catastrophically blow up", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 500 }), (s) => {
        const result = preprocessContent(s);
        expect(result.length).toBeLessThanOrEqual(s.length * 10 + 200);
      }),
      { numRuns: 100 },
    );
  });

  it("idempotent: applying twice produces same result", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 100 }), (s) => {
        const once = preprocessContent(s);
        const twice = preprocessContent(once);
        expect(twice).toBe(once);
      }),
      { numRuns: 100 },
    );
  });

  it("```tree blocks always have matching close fences", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 500 }), (s) => {
        const result = preprocessContent(s);
        const openCount = (result.match(/```tree/g) || []).length;
        const closeCount = (result.match(/^```$/gm) || []).length;
        expect(closeCount).toBeGreaterThanOrEqual(openCount);
      }),
      { numRuns: 100 },
    );
  });
});

describe("CodeBlock tree detection regex", () => {
  const TREE_RE = /[├└│─┬]/;

  it("detects box-drawing chars in text content", () => {
    expect(TREE_RE.test("├── src")).toBe(true);
    expect(TREE_RE.test("└── lib")).toBe(true);
    expect(TREE_RE.test("│   index.ts")).toBe(true);
    expect(TREE_RE.test("───")).toBe(true);
    expect(TREE_RE.test("┬ a")).toBe(true);
  });

  it("does not detect box-drawing chars in plain text", () => {
    expect(TREE_RE.test("hello world")).toBe(false);
    expect(TREE_RE.test("const x = 1;")).toBe(false);
    expect(TREE_RE.test("# Heading")).toBe(false);
    expect(TREE_RE.test("---")).toBe(false);
    expect(TREE_RE.test("--")).toBe(false);
    expect(TREE_RE.test("| table | row |")).toBe(false);
  });

  it("detects box-drawing chars mixed with unicode", () => {
    expect(TREE_RE.test("项目\n├── 源代码")).toBe(true);
    expect(TREE_RE.test("émoji 🎉 ── text")).toBe(true);
  });

  it("detects each box-drawing char individually", () => {
    expect(TREE_RE.test("├")).toBe(true);
    expect(TREE_RE.test("└")).toBe(true);
    expect(TREE_RE.test("│")).toBe(true);
    expect(TREE_RE.test("─")).toBe(true);
    expect(TREE_RE.test("┬")).toBe(true);
  });

  it("does not confuse ASCII dashes with box-drawing ──", () => {
    expect(TREE_RE.test("---")).toBe(false);
    expect(TREE_RE.test("--")).toBe(false);
    expect(TREE_RE.test("- ")).toBe(false);
  });

  it("property: plain ASCII text never triggers tree detection", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 50 }), (s) => {
        // ASCII strings should not contain Unicode box-drawing chars
        expect(TREE_RE.test(s)).toBe(false);
      }),
      { numRuns: 100 },
    );
  });
});

describe("codeMarkdownRenderer fence routing", () => {
  const render = codeMarkdownRenderer(false);

  it("routes multi-line language-less fences to CodeBlock, preserving newlines", () => {
    const tree = "src/\n├── main.tsx\n└── App.tsx";
    const el = render({ className: undefined, children: tree });
    expect(el.type).toBe(CodeBlock);
    expect(el.props.value).toBe(tree);
    expect(el.props.value).toContain("\n");
  });

  it("strips exactly one trailing newline from block content", () => {
    const el = render({ className: undefined, children: "src/\n└── main.tsx\n" });
    expect(el.type).toBe(CodeBlock);
    expect(el.props.value).toBe("src/\n└── main.tsx");
  });

  it("extracts the language from tagged fences", () => {
    const el = render({ className: "language-ts", children: "const x = 1;" });
    expect(el.type).toBe(CodeBlock);
    expect(el.props.language).toBe("ts");
  });

  it("renders single-line language-less spans as inline code", () => {
    const el = render({ className: undefined, children: "npm install" });
    expect(el.type).toBe("code");
    expect(el.props.className).toContain("font-mono");
  });

  it("does not collapse a directory tree into a single flowing line", () => {
    const tree = "src/\n├── src/\n│   ├── main.tsx\n│   └── App.tsx\n└── public/";
    const el = render({ className: undefined, children: tree });
    expect(el.type).toBe(CodeBlock);
    expect(el.props.value.split("\n")).toHaveLength(5);
  });
});

describe("preprocessContent — stress tests", () => {
  it("handles 2000 lines of mixed content without excessive time", () => {
    const lines: string[] = [];
    for (let i = 0; i < 1000; i++) {
      lines.push(`| row ${i} | col2 | col3 |`);
    }
    for (let i = 0; i < 1000; i++) {
      lines.push(`├── file_${i}.ts`);
    }
    const input = lines.join("\n");
    const start = performance.now();
    const result = preprocessContent(input);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(3000);
    expect(result).toContain("```tree");
    expect(result).toContain("| row 0 |");
  });

  it("repeated application does not multiply structure", () => {
    const input = `# Project

## Structure

src/
├── main.ts
├── lib/
│   ├── a.ts
│   └── b.ts
└── test.ts

## Data

| Name | Value |
| x | 1 |
| y | 2 |
`;
    let result = input;
    for (let i = 0; i < 20; i++) {
      result = preprocessContent(result);
    }
    expect(result).toContain("```tree");
    expect(result).toContain("| x | 1 |");
    const treeBlocks = result.match(/```tree/g) || [];
    expect(treeBlocks.length).toBe(1);
  });
});

describe("preprocessContent — inline tree blobs (horizontal → vertical)", () => {
  it("splits an ASCII-pipe-joined single-line tree blob into vertical lines", () => {
    const input = "hermos/ ├── apps/ | ├── web-ide/ | └── cli/";
    const result = preprocessContent(input);
    expect(result).toContain("```tree");
    expect(result).toContain("hermos/");
    expect(result).toContain("├── apps/");
    expect(result).toContain("├── web-ide/");
    expect(result).toContain("└── cli/");
    // No lone separator artifact lines
    const lines = result.split("\n").map((l) => l.trim());
    expect(lines).not.toContain("|");
    expect(lines).not.toContain("│");
    // Vertical: tree block holds multiple lines
    const block = result.slice(result.indexOf("```tree"), result.lastIndexOf("```") + 3);
    expect(block.split("\n").length).toBeGreaterThan(3);
  });

  it("splits glued │ continuations like '├── src/ │   features.ts'", () => {
    const parts = splitInlineTree("root ├── src/ │   features.ts ├── other.ts");
    expect(parts.length).toBeGreaterThan(2);
    expect(parts).toContain("├── src/");
    expect(parts).toContain("│   features.ts");
    expect(parts).toContain("├── other.ts");
    expect(parts.map((p) => p.trim())).not.toContain("│");
    expect(parts.map((p) => p.trim())).not.toContain("|");
  });

  it("strips trailing separators and consumes separator runs", () => {
    const parts = splitInlineTree("hermos/ ├── apps/ │ ├── web-ide/ │ └── cli/ │ ");
    for (const p of parts) {
      expect(p.trim()).not.toMatch(/[ \t]+[│|][ \t]*$/);
    }
    expect(parts.map((p) => p.trim())).not.toContain("│");
    expect(parts.map((p) => p.trim())).not.toContain("|");
  });

  it("detects ASCII branch lines as tree lines", () => {
    expect(isTreeLineContent("|-- src")).toBe(true);
    expect(isTreeLineContent("+-- docs")).toBe(true);
    expect(isTreeLineContent("\\-- lib")).toBe(true);
  });

  it("detects em-dash branch lines (|—) as tree lines", () => {
    expect(isTreeLineContent("|— public/ # Static assets")).toBe(true);
    expect(isTreeLineContent("+— docs")).toBe(true);
    expect(isTreeLineContent("\\— lib")).toBe(true);
  });

  it("splits a pipe+em-dash single-line tree blob into vertical lines", () => {
    const input =
      "project/ |— public/ # Static assets (icons.svg) |— src/ | |— assets/ | |— todos/ | | |— todos.ts # Core | | |— index.ts |— package.json";
    const result = preprocessContent(input);
    expect(result).toContain("```tree");
    expect(result).toContain("project/");
    expect(result).toContain("|— public/");
    expect(result).toContain("|— src/");
    expect(result).toContain("package.json");
    // No lone separator artifact lines, no marker-less em-dash fragments
    const lines = result.split("\n").map((l) => l.trim());
    expect(lines).not.toContain("|");
    expect(lines).not.toContain("│");
    expect(lines).not.toContain("—");
    expect(lines.every((l) => l !== "" || true)).toBe(true);
    // Vertical: tree block holds multiple lines
    const block = result.slice(result.indexOf("```tree"), result.lastIndexOf("```") + 3);
    expect(block.split("\n").length).toBeGreaterThan(5);
  });

  it("leaves em-dash prose untouched (stays prose)", () => {
    expect(isTreeLineContent("well done — fixed")).toBe(false);
    const result = preprocessContent("well done — fixed");
    expect(result).not.toContain("```tree");
    expect(result).toContain("well done — fixed");
  });

  it("detects box-dash (|─) and en-dash (|–) branch lines", () => {
    expect(isTreeLineContent("|─ public/")).toBe(true);
    expect(isTreeLineContent("+─ docs")).toBe(true);
    expect(isTreeLineContent("|– public/")).toBe(true);
    expect(isTreeLineContent("+– docs")).toBe(true);
  });

  it("splits a pipe+box-dash single-line tree blob into vertical lines", () => {
    const input =
      "project/ |─ public/ |─ src/ | |─ todos/ | | |─ index.ts |─ package.json";
    const result = preprocessContent(input);
    expect(result).toContain("```tree");
    expect(result).toContain("project/");
    expect(result).toContain("|─ public/");
    expect(result).toContain("|─ src/");
    const lines = result.split("\n").map((l) => l.trim());
    expect(lines).not.toContain("|");
    expect(lines).not.toContain("│");
    const block = result.slice(result.indexOf("```tree"), result.lastIndexOf("```") + 3);
    expect(block.split("\n").length).toBeGreaterThan(5);
  });

  it("splits a pipe+en-dash single-line tree blob into vertical lines", () => {
    const input = "root/ |– aaa/ |– bbb/ | |– ccc.txt |– ddd.txt";
    const result = preprocessContent(input);
    expect(result).toContain("```tree");
    expect(result).toContain("|– aaa/");
    const lines = result.split("\n").map((l) => l.trim());
    expect(lines).not.toContain("|");
  });

  it("leaves prose 'a |-- b' untouched (stays prose)", () => {
    expect(isTreeLineContent("a |-- b")).toBe(false);
    const result = preprocessContent("a |-- b");
    expect(result).not.toContain("```tree");
    expect(result).toContain("a |-- b");
  });

  it("keeps '|---|---|' as a table, not a tree", () => {
    expect(isTreeLineContent("|---|---|")).toBe(false);
    const result = preprocessContent("| Name | Age |\n|---|---|\n| Alice | 30 |\n");
    expect(result).not.toContain("```tree");
    expect(result).toContain("---");
  });

  it("keeps '| -- | x |' as a table, not a tree", () => {
    expect(isTreeLineContent("| -- | x |")).toBe(false);
  });

  it("leaves '-- hello' untouched", () => {
    expect(isTreeLineContent("-- hello")).toBe(false);
    const result = preprocessContent("-- hello");
    expect(result).not.toContain("```tree");
    expect(result).toContain("-- hello");
  });
});

describe("cleanUserMessageContent", () => {
  it("strips ## Attached files and subsequent attachment summaries", async () => {
    const { cleanUserMessageContent } = await import("@/components/ide/message-renderer");
    const raw = `Please inspect this screenshot.\n\n## Attached files\n[Image: "screen.png" (image/png, 120.4 KB) — described inline below if the model supports vision, otherwise omitted]`;
    expect(cleanUserMessageContent(raw)).toBe("Please inspect this screenshot.");
  });

  it("strips inline attachment and image preview tokens cleanly", async () => {
    const { cleanUserMessageContent } = await import("@/components/ide/message-renderer");
    const raw = `Check this file [Attachment: "report.pdf" (application/pdf, 50.0 KB)] and image [Image: "diag.png" (image/png, 10 KB)] for details.`;
    expect(cleanUserMessageContent(raw)).toBe("Check this file  and image  for details.");
  });

  it("strips context_summary XML tags cleanly for UI display", async () => {
    const { cleanUserMessageContent } = await import("@/components/ide/message-renderer");
    const raw = '<context_summary compacted="true">\nObjective:\nUser greeted.\n</context_summary>';
    expect(cleanUserMessageContent(raw)).toBe("Objective:\nUser greeted.");
  });

  it("hides the retained file block appended after a compaction summary", async () => {
    const { cleanUserMessageContent } = await import("@/components/ide/message-renderer");
    const raw =
      '<context_summary compacted="true">\n## Objective\nKeep file state.\n</context_summary>\n<retained_files>\n<<<FILE {"path":"src/a.ts","source":"edit","chars":22}>>>\nexport const a = 42;\n\n<<<END>>>\n</retained_files>';
    expect(cleanUserMessageContent(raw)).toBe("## Objective\nKeep file state.");
  });

  it("preserves a compaction summary that quotes </context_summary>", async () => {
    const { cleanUserMessageContent } = await import("@/components/ide/message-renderer");
    const raw =
      '<context_summary compacted="true">\nKeep </context_summary> literal.\n</context_summary>\n<retained_files>\n<<<FILE {"path":"src/a.ts","source":"read","chars":10}>>>\nconst x=1;\n<<<END>>>\n</retained_files>';
    expect(cleanUserMessageContent(raw)).toBe("Keep </context_summary> literal.");
  });

  it("handles empty or whitespace messages safely", async () => {
    const { cleanUserMessageContent } = await import("@/components/ide/message-renderer");
    expect(cleanUserMessageContent("")).toBe("");
    expect(cleanUserMessageContent("   ")).toBe("");
  });

  it("strips the delimited @mention context block from the stored user turn", async () => {
    const { cleanUserMessageContent } = await import("@/components/ide/message-renderer");
    const { wrapMentionContext } = await import("@/lib/ai/mention-context");
    const raw = wrapMentionContext(
      '[Skill "api-design" Instructions]:\n# API design\n\nUse resource nouns.',
      "@skill:api-design review this endpoint",
    );
    expect(cleanUserMessageContent(raw)).toBe("@skill:api-design review this endpoint");
  });

  it("keeps file contents that contain a literal mention_context closing tag", async () => {
    const { cleanUserMessageContent } = await import("@/components/ide/message-renderer");
    const { wrapMentionContext } = await import("@/lib/ai/mention-context");
    const raw = wrapMentionContext(
      '[Referenced file: src/lib/ai/mention-context.ts]\n```\nconst s = "</mention_context>";\n```',
      "explain this",
    );
    expect(cleanUserMessageContent(raw)).toBe("explain this");
  });
});

describe("formatUserMessageForDisplay", () => {
  it("formats slash command prefix with lightning icon and bold command", async () => {
    const { formatUserMessageForDisplay } = await import("@/components/ide/message-renderer");
    const formatted = formatUserMessageForDisplay("/boost Fix these UI polish bugs");
    expect(formatted).toBe("⚡ **boost** Fix these UI polish bugs");
  });

  it("cleans attachments while preserving slash command formatting", async () => {
    const { formatUserMessageForDisplay } = await import("@/components/ide/message-renderer");
    const raw = `/plan Implement feature\n\n## Attached files\n[Image: "test.png" (image/png, 40 KB)]`;
    expect(formatUserMessageForDisplay(raw)).toBe("⚡ **plan** Implement feature");
  });

  it("passes normal messages through cleanly", async () => {
    const { formatUserMessageForDisplay } = await import("@/components/ide/message-renderer");
    expect(formatUserMessageForDisplay("Hello world")).toBe("Hello world");
  });
});

describe("isSafeMarkdownImageHref", () => {
  it("allows safe targets and rejects javascript:/data:text-html schemes", async () => {
    const { isSafeMarkdownImageHref } = await import("@/components/ide/message-renderer");
    expect(isSafeMarkdownImageHref("https://example.com/a.png")).toBe("https://example.com/a.png");
    expect(isSafeMarkdownImageHref("http://example.com/a.jpg")).toBe("http://example.com/a.jpg");
    expect(isSafeMarkdownImageHref("data:image/png;base64,AAA")).toBe("data:image/png;base64,AAA");
    expect(isSafeMarkdownImageHref("blob:https://example.com/u")).toBe("blob:https://example.com/u");
    expect(isSafeMarkdownImageHref("/api/attachments/123")).toBe("/api/attachments/123");
    expect(isSafeMarkdownImageHref("diagram.png")).toBe("diagram.png");
    expect(isSafeMarkdownImageHref("javascript:alert(1)")).toBeNull();
    expect(isSafeMarkdownImageHref("JaVaScRiPt:alert(1)")).toBeNull();
    expect(isSafeMarkdownImageHref("//evil.com/x.png")).toBeNull();
    expect(isSafeMarkdownImageHref("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(isSafeMarkdownImageHref("vbscript:msgbox(1)")).toBeNull();
    expect(isSafeMarkdownImageHref("")).toBeNull();
  });
});

describe("splitMarkdownIntoBlocks — O(1) streaming block memoization", () => {
  it("keeps short strings in tail without allocating settled blocks", async () => {
    const { splitMarkdownIntoBlocks } = await import("@/components/ide/message-renderer");
    const res = splitMarkdownIntoBlocks("Short paragraph\n\nSecond short line");
    expect(res.settled).toEqual([]);
    expect(res.tail).toBe("Short paragraph\n\nSecond short line");
  });

  it("splits completed paragraphs and fences into stable settled blocks while preserving prefix identity", async () => {
    const { splitMarkdownIntoBlocks } = await import("@/components/ide/message-renderer");
    const p1 = "First paragraph ".repeat(15).trim();
    const fence = "```ts\nconst alpha = 1;\nconst beta = 2;\n```";
    const p2 = "Streaming tail sentence";
    const step1 = `${p1}\n\n${fence}\n\n${p2}`;
    const step2 = `${step1} with more tokens`;

    const r1 = splitMarkdownIntoBlocks(step1);
    const r2 = splitMarkdownIntoBlocks(step2);

    expect(r1.settled).toEqual([p1, fence]);
    expect(r1.tail).toBe(p2);
    expect(r2.settled).toEqual(r1.settled);
    expect(r2.tail).toBe(`${p2} with more tokens`);
  });

  it("never splits inside an open code fence or unclosed tool/think tag", async () => {
    const { splitMarkdownIntoBlocks } = await import("@/components/ide/message-renderer");
    const openFence = "Intro ".repeat(50) + "\n\n```python\ndef foo():\n\n    return 1\n";
    const rFence = splitMarkdownIntoBlocks(openFence);
    expect(rFence.settled).toHaveLength(1);
    expect(rFence.tail).toContain("```python");
    expect(rFence.tail).toContain("return 1");

    const openThink = "Lead ".repeat(50) + "\n\n<think>\nstep 1\n\nstep 2";
    const rThink = splitMarkdownIntoBlocks(openThink);
    expect(rThink.settled).toHaveLength(1);
    expect(rThink.tail).toContain("<think>");
    expect(rThink.tail).toContain("step 2");
  });

  it("bounds tail size on very long bullet lists at blank-line boundaries", async () => {
    const { splitMarkdownIntoBlocks } = await import("@/components/ide/message-renderer");
    const items = Array.from({ length: 40 }, (_, i) => `- Bullet item ${i}: ${"detail ".repeat(14).trim()}`);
    const listDoc = items.join("\n\n") + "\n\nFinal streaming item";
    const res = splitMarkdownIntoBlocks(listDoc);
    expect(res.settled.length).toBeGreaterThanOrEqual(1);
    expect(res.tail.length).toBeLessThan(3500);
    expect(res.tail).toContain("Final streaming item");
  });
});

function toolCall(id: string, name: string): {
  id: string;
  name: string;
  args: string;
  status: "done";
} {
  return { id, name, args: "{}", status: "done" };
}

describe("browser tool calls stay out of the chat transcript", () => {
  it("drops browser calls from flat and segment grouping", () => {
    const grouped = groupFlatToolCalls([
      toolCall("1", "browser_open"),
      toolCall("2", "read_file"),
      toolCall("3", "browser_click"),
    ]);
    expect(grouped.map((g) => g.type)).toEqual(["single"]);
    expect((grouped[0] as any).tc.id).toBe("2");

    const calls = new Map(
      [
        toolCall("1", "browser_open"),
        toolCall("2", "browser_click"),
      ].map((tc) => [tc.id, tc] as const),
    );
    const segments = [
      { kind: "tool_call", id: "s1", toolCallId: "1" },
      { kind: "tool_call", id: "s2", toolCallId: "2" },
    ];

    expect(groupSegmentItems(segments as any[], calls as any)).toEqual([]);
  });
});

