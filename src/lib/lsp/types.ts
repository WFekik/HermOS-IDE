/**
 * Shared types for embedded TypeScript LanguageService and external stdio LSP clients.
 */

export type LspSeverity = "error" | "warning" | "info" | "hint";

export interface LspRange {
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
}

export interface LspDiagnostic {
  /** Workspace-relative POSIX path (or external label if outside workspace). */
  path: string;
  /** 1-based start line. */
  line: number;
  /** 1-based start column. */
  col: number;
  /** 1-based end line. */
  endLine: number;
  /** 1-based end column. */
  endCol: number;
  severity: LspSeverity;
  code?: string | number;
  source: string;
  message: string;
}

export interface LspHoverResult {
  contents: string;
  displayString?: string;
  documentation?: string;
  tags?: Array<{ name: string; text: string }>;
  range?: LspRange;
}

export interface LspLocation {
  path: string;
  line: number;
  col: number;
  endLine?: number;
  endCol?: number;
  preview?: string;
  isDefinition?: boolean;
  isWriteAccess?: boolean;
  external?: boolean;
}

export interface LspCompletionItem {
  label: string;
  kind: string;
  detail?: string;
  documentation?: string;
  insertText?: string;
  sortText?: string;
  commitCharacters?: string[];
}

export interface LspCompletionsResult {
  items: LspCompletionItem[];
  isIncomplete: boolean;
}

export interface LspSymbolNode {
  name: string;
  kind: string;
  detail?: string;
  line: number;
  col: number;
  endLine: number;
  endCol: number;
  children?: LspSymbolNode[];
}

export interface LspRenameEdit {
  path: string;
  edits: Array<{
    range: LspRange;
    newText: string;
  }>;
}

export interface LspServerStatus {
  id: string;
  languages: string[];
  extensions: string[];
  available: boolean;
  running: boolean;
  source: "embedded" | "stdio";
  command?: string;
  lastError?: string | null;
}
