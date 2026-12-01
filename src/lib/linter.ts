import ts from "typescript";
import type { SymbolLanguage } from "@/lib/symbols";

/**
 * AST-backed JS/TS linter (caps: 100 diagnostics/file, 1MB input).
 * Uses TypeScript's parser so comments, regex literals, and multi-line template literals
 * never trigger false positives.
 */

export interface Diagnostic {
  /** 1-based line number. */
  line: number;
  /** 1-based column number. */
  column: number;
  severity: "error" | "warning";
  message: string;
  /** Rule identifier (e.g. "no-console"). */
  rule: string;
}

const MAX_CONTENT_BYTES = 1_000_000;
const MAX_DIAGNOSTICS = 100;

function scriptKindFor(language: SymbolLanguage): ts.ScriptKind {
  switch (language) {
    case "tsx":
      return ts.ScriptKind.TSX;
    case "jsx":
      return ts.ScriptKind.JSX;
    case "javascript":
      return ts.ScriptKind.JS;
    case "typescript":
    default:
      return ts.ScriptKind.TS;
  }
}

function lineColOf(sf: ts.SourceFile, pos: number): { line: number; column: number } {
  const safe = Math.max(0, Math.min(sf.text.length, pos));
  const lc = sf.getLineAndCharacterOfPosition(safe);
  return { line: lc.line + 1, column: lc.character + 1 };
}

function isCommentedEmptyBlock(content: string, block: ts.Block): boolean {
  const openPos = block.getStart();
  const closePos = block.getEnd();
  const inner = content.slice(openPos + 1, Math.max(openPos + 1, closePos - 1));
  return /\/\/|\/\*/.test(inner);
}

/**
 * Lints JS/TS/JSX/TSX source code using TypeScript's AST, returning diagnostics capped at 100 entries.
 */
export function lintContent(
  content: string,
  language: SymbolLanguage,
): Diagnostic[] {
  if (typeof content !== "string") return [];
  if (content.length === 0) return [];
  if (content.length > MAX_CONTENT_BYTES) return [];

  const ext =
    language === "tsx"
      ? "tsx"
      : language === "jsx"
        ? "jsx"
        : language === "javascript"
          ? "js"
          : "ts";

  const sf = ts.createSourceFile(
    `lint.${ext}`,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(language),
  );

  const diags: Diagnostic[] = [];
  const push = (d: Diagnostic): boolean => {
    if (diags.length >= MAX_DIAGNOSTICS) return false;
    diags.push(d);
    return true;
  };

  const visit = (node: ts.Node): void => {
    if (diags.length >= MAX_DIAGNOSTICS) return;

    // Rule: no-console
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "console"
    ) {
      const pos = lineColOf(sf, node.expression.getStart(sf));
      const method = node.expression.name.text;
      if (
        !push({
          line: pos.line,
          column: pos.column,
          severity: "warning",
          message: `Unexpected console statement: console.${method}(`,
          rule: "no-console",
        })
      ) {
        return;
      }
    }

    // Rule: no-debugger
    if (node.kind === ts.SyntaxKind.DebuggerStatement) {
      const pos = lineColOf(sf, node.getStart(sf));
      if (
        !push({
          line: pos.line,
          column: pos.column,
          severity: "error",
          message: "Unexpected 'debugger' statement.",
          rule: "no-debugger",
        })
      ) {
        return;
      }
    }

    // Rule: no-unused-var (legacy `var` declarations)
    if (
      ts.isVariableDeclarationList(node) &&
      (node.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) === 0
    ) {
      const pos = lineColOf(sf, node.getStart(sf));
      if (
        !push({
          line: pos.line,
          column: pos.column,
          severity: "warning",
          message: "Avoid 'var' — prefer 'let' or 'const'.",
          rule: "no-unused-var",
        })
      ) {
        return;
      }
    }

    // Rule: eqeqeq (`==` / `!=`)
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken)
    ) {
      const pos = lineColOf(sf, node.operatorToken.getStart(sf));
      const isEq = node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken;
      if (
        !push({
          line: pos.line,
          column: pos.column,
          severity: "warning",
          message: isEq
            ? "Use '===' instead of '==' for strict equality."
            : "Use '!==' instead of '!=' for strict inequality.",
          rule: "eqeqeq",
        })
      ) {
        return;
      }
    }

    // Rule: no-empty-block — catch empty control-flow blocks (NOT intentional `() => {}` or commented catch blocks)
    if (ts.isBlock(node) && node.statements.length === 0) {
      const p = node.parent;
      const isFunctionBody =
        ts.isArrowFunction(p) ||
        ts.isFunctionExpression(p) ||
        ts.isFunctionDeclaration(p) ||
        ts.isMethodDeclaration(p) ||
        ts.isConstructorDeclaration(p) ||
        ts.isGetAccessorDeclaration(p) ||
        ts.isSetAccessorDeclaration(p);

      if (!isFunctionBody && !isCommentedEmptyBlock(content, node)) {
        const pos = lineColOf(sf, node.getStart(sf));
        if (
          !push({
            line: pos.line,
            column: pos.column,
            severity: "warning",
            message: "Empty block — missing implementation?",
            rule: "no-empty-block",
          })
        ) {
          return;
        }
      }
    }

    // Empty class body (`class Foo {}`)
    if (ts.isClassDeclaration(node) && node.members.length === 0) {
      const openBraceIdx = content.indexOf("{", node.getStart(sf));
      const pos = lineColOf(sf, openBraceIdx !== -1 ? openBraceIdx : node.getStart(sf));
      const name = node.name?.text ?? "anonymous";
      if (
        !push({
          line: pos.line,
          column: pos.column,
          severity: "warning",
          message: `Empty class body for '${name}'.`,
          rule: "no-empty-block",
        })
      ) {
        return;
      }
    }

    // Rule: semi — check AST statements that require/expect trailing `;`
    if (
      ts.isExpressionStatement(node) ||
      ts.isVariableStatement(node) ||
      ts.isReturnStatement(node) ||
      ts.isBreakStatement(node) ||
      ts.isContinueStatement(node) ||
      ts.isThrowStatement(node) ||
      ts.isImportDeclaration(node) ||
      (ts.isExportDeclaration(node) && !node.exportClause)
    ) {
      // Skip `for (let x = 0; ...)` variable declaration lists (not VariableStatement) and verify end char.
      const endPos = node.getEnd();
      if (endPos > 0 && content[endPos - 1] !== ";") {
        const pos = lineColOf(sf, endPos);
        if (
          !push({
            line: pos.line,
            column: pos.column,
            severity: "warning",
            message: "Missing semicolon at end of statement.",
            rule: "semi",
          })
        ) {
          return;
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);

  diags.sort((a, b) => a.line - b.line || a.column - b.column);
  return diags;
}
