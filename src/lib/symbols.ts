import ts from "typescript";
import type { LspSymbolNode } from "@/lib/lsp/types";

/**
 * AST-backed JS/TS symbol extractor (cap: 500 symbols/file, 1MB input).
 * Uses TypeScript's parser (`ts.createSourceFile`) for accurate nested signatures,
 * inheritance clauses, interfaces, enums, exports, and hierarchical trees.
 */

export type SymbolLanguage =
  | "typescript"
  | "javascript"
  | "tsx"
  | "jsx";

export interface SymbolInfo {
  name: string;
  kind:
    | "function"
    | "class"
    | "interface"
    | "type"
    | "const"
    | "export"
    | "import";
  /** 1-based line number where the symbol is declared. */
  line: number;
  /** 1-based column number where the symbol starts. */
  col?: number;
  /** 1-based line number where the symbol ends. */
  endLine?: number;
  /** Enclosing class/module name for methods/members. */
  containerName?: string;
  /** For named exports: the exported name (or "default" for `export default`). */
  exportName?: string;
  /** For functions/arrow consts: the raw parameter list as a string. */
  params?: string;
}

const MAX_CONTENT_BYTES = 1_000_000;
const MAX_SYMBOLS = 500;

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

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(mods?.some((m) => m.kind === kind));
}

function formatParams(sf: ts.SourceFile, params: ts.NodeArray<ts.ParameterDeclaration>): string {
  return params.map((p) => p.getText(sf)).join(", ");
}

function lineColOf(sf: ts.SourceFile, pos: number): { line: number; col: number } {
  const safe = Math.max(0, Math.min(sf.text.length, pos));
  const lc = sf.getLineAndCharacterOfPosition(safe);
  return { line: lc.line + 1, col: lc.character + 1 };
}

/**
 * Extracts flat symbol list from JS/TS/TSX/JSX content via TypeScript's AST parser.
 */
export function extractSymbols(
  content: string,
  language: SymbolLanguage,
): SymbolInfo[] {
  if (typeof content !== "string") return [];
  if (content.length === 0) return [];
  if (content.length > MAX_CONTENT_BYTES) return [];

  const isTS = language === "typescript" || language === "tsx";
  const sf = ts.createSourceFile(
    `file.${language === "tsx" ? "tsx" : language === "jsx" ? "jsx" : language === "javascript" ? "js" : "ts"}`,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(language),
  );

  const symbols: SymbolInfo[] = [];
  const push = (sym: SymbolInfo): boolean => {
    if (symbols.length >= MAX_SYMBOLS) return false;
    symbols.push(sym);
    return true;
  };

  const visit = (node: ts.Node, containerName?: string): boolean => {
    if (symbols.length >= MAX_SYMBOLS) return false;

    if (ts.isFunctionDeclaration(node)) {
      const isExport = hasModifier(node, ts.SyntaxKind.ExportKeyword);
      const isDefault = hasModifier(node, ts.SyntaxKind.DefaultKeyword);
      const name = node.name?.text ?? (isDefault ? "default" : "");
      if (name) {
        const start = lineColOf(sf, node.getStart(sf));
        const end = lineColOf(sf, node.getEnd());
        if (
          !push({
            name,
            kind: "function",
            line: start.line,
            col: start.col,
            endLine: end.line,
            ...(containerName ? { containerName } : {}),
            ...(isDefault ? { exportName: "default" } : isExport ? { exportName: name } : {}),
            params: formatParams(sf, node.parameters),
          })
        ) {
          return false;
        }
      }
      return true;
    }

    if (ts.isClassDeclaration(node)) {
      const isExport = hasModifier(node, ts.SyntaxKind.ExportKeyword);
      const isDefault = hasModifier(node, ts.SyntaxKind.DefaultKeyword);
      const name = node.name?.text ?? (isDefault ? "default" : "");
      if (name) {
        const start = lineColOf(sf, node.getStart(sf));
        const end = lineColOf(sf, node.getEnd());
        if (
          !push({
            name,
            kind: "class",
            line: start.line,
            col: start.col,
            endLine: end.line,
            ...(containerName ? { containerName } : {}),
            ...(isDefault ? { exportName: "default" } : isExport ? { exportName: name } : {}),
          })
        ) {
          return false;
        }
        for (const member of node.members) {
          if (
            (ts.isMethodDeclaration(member) ||
              ts.isGetAccessorDeclaration(member) ||
              ts.isSetAccessorDeclaration(member)) &&
            member.name
          ) {
            const mName = member.name.getText(sf);
            const mStart = lineColOf(sf, member.getStart(sf));
            const mEnd = lineColOf(sf, member.getEnd());
            if (
              !push({
                name: mName,
                kind: "function",
                line: mStart.line,
                col: mStart.col,
                endLine: mEnd.line,
                containerName: name,
                params: formatParams(sf, member.parameters),
              })
            ) {
              return false;
            }
          }
        }
      }
      return true;
    }

    if (ts.isVariableStatement(node)) {
      const isConst = (node.declarationList.flags & ts.NodeFlags.Const) !== 0;
      const isExport = hasModifier(node, ts.SyntaxKind.ExportKeyword);
      if (isConst) {
        for (const decl of node.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name)) continue;
          const name = decl.name.text;
          const start = lineColOf(sf, decl.getStart(sf));
          const end = lineColOf(sf, decl.getEnd());
          let params: string | undefined;
          if (decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) {
            params = formatParams(sf, decl.initializer.parameters);
          }
          if (
            !push({
              name,
              kind: "const",
              line: start.line,
              col: start.col,
              endLine: end.line,
              ...(containerName ? { containerName } : {}),
              ...(isExport ? { exportName: name } : {}),
              ...(params !== undefined ? { params } : {}),
            })
          ) {
            return false;
          }
        }
      }
      return true;
    }

    if (isTS && ts.isInterfaceDeclaration(node)) {
      const start = lineColOf(sf, node.getStart(sf));
      const end = lineColOf(sf, node.getEnd());
      const isExport = hasModifier(node, ts.SyntaxKind.ExportKeyword);
      return push({
        name: node.name.text,
        kind: "interface",
        line: start.line,
        col: start.col,
        endLine: end.line,
        ...(isExport ? { exportName: node.name.text } : {}),
      });
    }

    if (isTS && ts.isTypeAliasDeclaration(node)) {
      const start = lineColOf(sf, node.getStart(sf));
      const end = lineColOf(sf, node.getEnd());
      const isExport = hasModifier(node, ts.SyntaxKind.ExportKeyword);
      return push({
        name: node.name.text,
        kind: "type",
        line: start.line,
        col: start.col,
        endLine: end.line,
        ...(isExport ? { exportName: node.name.text } : {}),
      });
    }

    if (isTS && ts.isEnumDeclaration(node)) {
      const start = lineColOf(sf, node.getStart(sf));
      const end = lineColOf(sf, node.getEnd());
      const isExport = hasModifier(node, ts.SyntaxKind.ExportKeyword);
      return push({
        name: node.name.text,
        kind: "type",
        line: start.line,
        col: start.col,
        endLine: end.line,
        ...(isExport ? { exportName: node.name.text } : {}),
      });
    }

    if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const spec of node.exportClause.elements) {
        const local = spec.propertyName?.text ?? spec.name.text;
        const start = lineColOf(sf, spec.getStart(sf));
        if (
          !push({
            name: local,
            kind: "export",
            line: start.line,
            col: start.col,
            exportName: local,
          })
        ) {
          return false;
        }
      }
      return true;
    }

    if (ts.isImportDeclaration(node) && node.importClause) {
      const clause = node.importClause;
      if (clause.name) {
        const start = lineColOf(sf, clause.name.getStart(sf));
        if (
          !push({
            name: clause.name.text,
            kind: "import",
            line: start.line,
            col: start.col,
          })
        ) {
          return false;
        }
      }
      if (clause.namedBindings) {
        if (ts.isNamedImports(clause.namedBindings)) {
          for (const spec of clause.namedBindings.elements) {
            const start = lineColOf(sf, spec.getStart(sf));
            if (
              !push({
                name: spec.name.text,
                kind: "import",
                line: start.line,
                col: start.col,
              })
            ) {
              return false;
            }
          }
        } else if (ts.isNamespaceImport(clause.namedBindings)) {
          const start = lineColOf(sf, clause.namedBindings.name.getStart(sf));
          if (
            !push({
              name: clause.namedBindings.name.text,
              kind: "import",
              line: start.line,
              col: start.col,
            })
          ) {
            return false;
          }
        }
      }
      return true;
    }

    ts.forEachChild(node, (child) => {
      if (symbols.length < MAX_SYMBOLS) {
        visit(child, containerName);
      }
    });
    return true;
  };

  for (const stmt of sf.statements) {
    if (!visit(stmt)) break;
  }

  symbols.sort((a, b) => a.line - b.line || (a.col ?? 0) - (b.col ?? 0));
  return symbols;
}

/**
 * Extracts a hierarchical symbol tree for JS/TS/TSX/JSX content.
 */
export function extractSymbolTree(
  content: string,
  language: SymbolLanguage,
): LspSymbolNode[] {
  if (typeof content !== "string" || content.length === 0 || content.length > MAX_CONTENT_BYTES) {
    return [];
  }
  const isTS = language === "typescript" || language === "tsx";
  const sf = ts.createSourceFile(
    `file.${language === "tsx" ? "tsx" : language === "jsx" ? "jsx" : language === "javascript" ? "js" : "ts"}`,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(language),
  );

  const buildNode = (node: ts.Node): LspSymbolNode | null => {
    const s = lineColOf(sf, node.getStart(sf));
    const e = lineColOf(sf, node.getEnd());

    if (ts.isFunctionDeclaration(node)) {
      const name = node.name?.text ?? (hasModifier(node, ts.SyntaxKind.DefaultKeyword) ? "default" : "");
      if (!name) return null;
      return {
        name,
        kind: "function",
        detail: `(${formatParams(sf, node.parameters)})`,
        line: s.line,
        col: s.col,
        endLine: e.line,
        endCol: e.col,
      };
    }

    if (ts.isClassDeclaration(node)) {
      const name = node.name?.text ?? (hasModifier(node, ts.SyntaxKind.DefaultKeyword) ? "default" : "");
      if (!name) return null;
      const children: LspSymbolNode[] = [];
      for (const m of node.members) {
        if (ts.isConstructorDeclaration(m)) {
          const ms = lineColOf(sf, m.getStart(sf));
          const me = lineColOf(sf, m.getEnd());
          children.push({
            name: "constructor",
            kind: "method",
            detail: `(${formatParams(sf, m.parameters)})`,
            line: ms.line,
            col: ms.col,
            endLine: me.line,
            endCol: me.col,
          });
        } else if (
          (ts.isMethodDeclaration(m) || ts.isGetAccessorDeclaration(m) || ts.isSetAccessorDeclaration(m)) &&
          m.name
        ) {
          const ms = lineColOf(sf, m.getStart(sf));
          const me = lineColOf(sf, m.getEnd());
          children.push({
            name: m.name.getText(sf),
            kind: "method",
            detail: `(${formatParams(sf, m.parameters)})`,
            line: ms.line,
            col: ms.col,
            endLine: me.line,
            endCol: me.col,
          });
        } else if (ts.isPropertyDeclaration(m) && m.name) {
          const ms = lineColOf(sf, m.getStart(sf));
          const me = lineColOf(sf, m.getEnd());
          children.push({
            name: m.name.getText(sf),
            kind: "property",
            line: ms.line,
            col: ms.col,
            endLine: me.line,
            endCol: me.col,
          });
        }
      }
      return {
        name,
        kind: "class",
        line: s.line,
        col: s.col,
        endLine: e.line,
        endCol: e.col,
        ...(children.length > 0 ? { children } : {}),
      };
    }

    if (isTS && ts.isInterfaceDeclaration(node)) {
      const children: LspSymbolNode[] = [];
      for (const m of node.members) {
        if ((ts.isPropertySignature(m) || ts.isMethodSignature(m)) && m.name) {
          const ms = lineColOf(sf, m.getStart(sf));
          const me = lineColOf(sf, m.getEnd());
          children.push({
            name: m.name.getText(sf),
            kind: ts.isMethodSignature(m) ? "method" : "property",
            line: ms.line,
            col: ms.col,
            endLine: me.line,
            endCol: me.col,
          });
        }
      }
      return {
        name: node.name.text,
        kind: "interface",
        line: s.line,
        col: s.col,
        endLine: e.line,
        endCol: e.col,
        ...(children.length > 0 ? { children } : {}),
      };
    }

    if (isTS && ts.isTypeAliasDeclaration(node)) {
      return {
        name: node.name.text,
        kind: "type",
        line: s.line,
        col: s.col,
        endLine: e.line,
        endCol: e.col,
      };
    }

    if (isTS && ts.isEnumDeclaration(node)) {
      const children: LspSymbolNode[] = node.members.map((m) => {
        const ms = lineColOf(sf, m.getStart(sf));
        const me = lineColOf(sf, m.getEnd());
        return {
          name: m.name.getText(sf),
          kind: "enumMember",
          line: ms.line,
          col: ms.col,
          endLine: me.line,
          endCol: me.col,
        };
      });
      return {
        name: node.name.text,
        kind: "enum",
        line: s.line,
        col: s.col,
        endLine: e.line,
        endCol: e.col,
        ...(children.length > 0 ? { children } : {}),
      };
    }

    return null;
  };

  const out: LspSymbolNode[] = [];
  for (const stmt of sf.statements) {
    if (out.length >= MAX_SYMBOLS) break;
    if (ts.isVariableStatement(stmt)) {
      const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const s = lineColOf(sf, decl.getStart(sf));
        const e = lineColOf(sf, decl.getEnd());
        const isFn =
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer));
        out.push({
          name: decl.name.text,
          kind: isFn ? "function" : isConst ? "const" : "variable",
          ...(isFn
            ? {
                detail: `(${formatParams(
                  sf,
                  (decl.initializer as ts.ArrowFunction | ts.FunctionExpression).parameters,
                )})`,
              }
            : {}),
          line: s.line,
          col: s.col,
          endLine: e.line,
          endCol: e.col,
        });
      }
      continue;
    }
    const built = buildNode(stmt);
    if (built) out.push(built);
  }
  return out;
}

/** Resolves {@link SymbolLanguage} from file extension, returning null if unsupported. */
export function languageFromExt(filename: string): SymbolLanguage | null {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".tsx")) return "tsx";
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) return "typescript";
  if (lower.endsWith(".jsx")) return "jsx";
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "javascript";
  return null;
}
