import fs from "fs";
import path from "path";
import { createRequire } from "module";
import ts from "typescript";
import type {
  LspCompletionItem,
  LspCompletionsResult,
  LspDiagnostic,
  LspHoverResult,
  LspLocation,
  LspRange,
  LspRenameEdit,
  LspSeverity,
  LspSymbolNode,
} from "./types";

const TS_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

const SKIP_SCAN_DIRS = new Set([
  "node_modules",
  ".git",
  ".svn",
  ".hg",
  ".next",
  ".next-build",
  ".turbo",
  ".cache",
  ".checkpoints",
  ".worktrees",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  ".venv",
  "venv",
  "__pycache__",
]);

const MAX_PROJECT_FILES = 2500;
const MAX_DIAGNOSTICS_PER_FILE = 100;
const MAX_WORKSPACE_DIAGNOSTICS = 250;
const MAX_WORKSPACE_SCAN_MS = 1500;
const MAX_CACHED_WORKSPACES = 8;
const MAX_COMPLETION_DETAILS = 25;

interface DirtyBuffer {
  fileName: string;
  content: string;
  version: number;
}

interface WorkspaceTsState {
  rootDir: string;
  tsRoot: string;
  service: ts.LanguageService;
  options: ts.CompilerOptions;
  projectFiles: Set<string>;
  fileVersions: Map<string, number>;
  dirtyBuffers: Map<string, DirtyBuffer>;
  configPath: string | null;
  configMtimeMs: number;
  lastUsedAt: number;
}

const g = globalThis as unknown as {
  __hermosTsServices?: Map<string, WorkspaceTsState>;
  __hermosTsDocRegistry?: ts.DocumentRegistry;
};

function getServicePool(): Map<string, WorkspaceTsState> {
  if (!g.__hermosTsServices) {
    g.__hermosTsServices = new Map();
  }
  return g.__hermosTsServices;
}

function getDocumentRegistry(): ts.DocumentRegistry {
  if (!g.__hermosTsDocRegistry) {
    g.__hermosTsDocRegistry = ts.createDocumentRegistry();
  }
  return g.__hermosTsDocRegistry;
}

let cachedTsLibDir: string | null = null;
function getTsLibDir(): string {
  if (cachedTsLibDir) return cachedTsLibDir;
  try {
    const req = createRequire(import.meta.url);
    cachedTsLibDir = path.dirname(req.resolve("typescript"));
    return cachedTsLibDir;
  } catch {
    cachedTsLibDir = path.join(process.cwd(), "node_modules", "typescript", "lib");
    return cachedTsLibDir;
  }
}

export function isTsSupportedFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".d.ts") || lower.endsWith(".d.mts") || lower.endsWith(".d.cts")) {
    return true;
  }
  const ext = path.extname(lower);
  return TS_EXTENSIONS.has(ext);
}

function toTsPath(p: string): string {
  return p.replace(/\\/g, "/");
}

function normalizeLookupKey(p: string): string {
  const posix = toTsPath(path.resolve(p));
  return process.platform === "win32" ? posix.toLowerCase() : posix;
}

function isSubpathOrEqual(target: string, base: string): boolean {
  const t = process.platform === "win32" ? target.toLowerCase() : target;
  const b = process.platform === "win32" ? base.toLowerCase() : base;
  if (t === b) return true;
  const bSep = b.endsWith(path.sep) ? b : b + path.sep;
  return t.startsWith(bSep);
}

function resolveInsideWorkspace(rootDir: string, relOrAbs: string): string | null {
  const base = path.resolve(rootDir);
  const abs = path.isAbsolute(relOrAbs)
    ? path.resolve(relOrAbs)
    : path.resolve(base, relOrAbs.replace(/^[/\\]+/, ""));
  if (!isSubpathOrEqual(abs, base)) {
    return null;
  }
  try {
    if (!fs.existsSync(base)) return abs;
    const realBase = fs.realpathSync(base);
    if (fs.existsSync(abs)) {
      const realAbs = fs.realpathSync(abs);
      if (!isSubpathOrEqual(realAbs, realBase)) return null;
    } else {
      try {
        if (fs.lstatSync(abs).isSymbolicLink()) return null;
      } catch {
        /* entry does not exist */
      }
      let checkDir = path.dirname(abs);
      while (!fs.existsSync(checkDir) && checkDir !== base && path.dirname(checkDir) !== checkDir) {
        checkDir = path.dirname(checkDir);
      }
      if (fs.existsSync(checkDir)) {
        const realCheck = fs.realpathSync(checkDir);
        if (!isSubpathOrEqual(realCheck, realBase)) return null;
      }
    }
  } catch {
    return null;
  }
  return abs;
}

function toWorkspaceRelPosix(rootDir: string, absOrTsPath: string): { path: string; external: boolean } {
  const base = path.resolve(rootDir);
  const abs = path.resolve(absOrTsPath);
  const rel = path.relative(base, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    const marker = "node_modules";
    const norm = toTsPath(abs);
    const idx = norm.lastIndexOf(`/${marker}/`);
    if (idx !== -1) {
      return { path: norm.slice(idx + 1), external: true };
    }
    return { path: path.basename(abs), external: true };
  }
  const posixRel = rel.split(path.sep).join("/");
  const inNodeModules =
    posixRel === "node_modules" || posixRel.startsWith("node_modules/");
  return { path: posixRel || ".", external: inNodeModules };
}

function defaultCompilerOptions(): ts.CompilerOptions {
  return {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    allowJs: true,
    checkJs: false,
    strict: true,
    esModuleInterop: true,
    allowSyntheticDefaultImports: true,
    resolveJsonModule: true,
    skipLibCheck: true,
    noEmit: true,
    isolatedModules: true,
  };
}

function loadProjectConfig(rootDir: string): {
  options: ts.CompilerOptions;
  fileNames: string[];
  configPath: string | null;
  configMtimeMs: number;
} {
  const tsRoot = toTsPath(path.resolve(rootDir));
  const configPath =
    ts.findConfigFile(tsRoot, ts.sys.fileExists, "tsconfig.json") ??
    ts.findConfigFile(tsRoot, ts.sys.fileExists, "jsconfig.json") ??
    null;

  if (configPath) {
    // Only honor configs located at or inside workspaceRoot (avoid picking up unrelated parent tsconfigs).
    const inside = resolveInsideWorkspace(rootDir, configPath);
    if (inside) {
      const readResult = ts.readConfigFile(configPath, ts.sys.readFile);
      if (!readResult.error && readResult.config) {
        const parsed = ts.parseJsonConfigFileContent(
          readResult.config,
          ts.sys,
          path.dirname(configPath),
          undefined,
          configPath,
        );
        const stat = fs.statSync(inside, { throwIfNoEntry: false });
        const filtered = parsed.fileNames
          .filter((f) => !isIgnoredProjectPath(rootDir, f))
          .slice(0, MAX_PROJECT_FILES);
        return {
          options: {
            ...defaultCompilerOptions(),
            ...parsed.options,
            noEmit: true,
            skipLibCheck: true,
          },
          fileNames: filtered,
          configPath,
          configMtimeMs: stat ? stat.mtimeMs : 0,
        };
      }
    }
  }

  return {
    options: defaultCompilerOptions(),
    fileNames: scanWorkspaceTsFiles(rootDir, MAX_PROJECT_FILES),
    configPath: null,
    configMtimeMs: 0,
  };
}

function isIgnoredProjectPath(rootDir: string, absFile: string): boolean {
  const rel = path.relative(path.resolve(rootDir), path.resolve(absFile));
  if (rel.startsWith("..") || path.isAbsolute(rel)) return true;
  const segments = rel.split(path.sep);
  for (let i = 0; i < segments.length - 1; i++) {
    if (SKIP_SCAN_DIRS.has(segments[i])) return true;
  }
  return false;
}

function scanWorkspaceTsFiles(rootDir: string, limit: number): string[] {
  const out: string[] = [];
  const queue: string[] = [path.resolve(rootDir)];

  while (queue.length > 0 && out.length < limit) {
    const dir = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (out.length >= limit) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_SCAN_DIRS.has(entry.name)) {
          queue.push(full);
        }
      } else if (entry.isFile() && isTsSupportedFile(entry.name)) {
        out.push(toTsPath(full));
      }
    }
  }
  return out;
}

function evictOldestIfNeeded(pool: Map<string, WorkspaceTsState>): void {
  if (pool.size < MAX_CACHED_WORKSPACES) return;
  let oldestKey: string | null = null;
  let oldestTs = Infinity;
  for (const [k, v] of pool.entries()) {
    if (v.lastUsedAt < oldestTs) {
      oldestTs = v.lastUsedAt;
      oldestKey = k;
    }
  }
  if (oldestKey) {
    const stale = pool.get(oldestKey);
    pool.delete(oldestKey);
    try {
      stale?.service.dispose();
    } catch {
      /* ignore dispose errors */
    }
  }
}

function getOrCreateWorkspaceState(workspaceRoot: string): WorkspaceTsState {
  const resolvedRoot = path.resolve(workspaceRoot);
  const key = normalizeLookupKey(resolvedRoot);
  const pool = getServicePool();
  const existing = pool.get(key);

  if (existing) {
    existing.lastUsedAt = Date.now();
    // Reload config if tsconfig/jsconfig changed on disk.
    if (existing.configPath) {
      const stat = fs.statSync(existing.configPath, { throwIfNoEntry: false });
      const mtime = stat ? stat.mtimeMs : 0;
      if (mtime !== existing.configMtimeMs) {
        const reloaded = loadProjectConfig(resolvedRoot);
        existing.options = reloaded.options;
        existing.configMtimeMs = reloaded.configMtimeMs;
        for (const f of reloaded.fileNames) {
          existing.projectFiles.add(f);
        }
      }
    }
    return existing;
  }

  evictOldestIfNeeded(pool);

  const loaded = loadProjectConfig(resolvedRoot);
  const tsRoot = toTsPath(resolvedRoot);
  const projectFiles = new Set<string>(loaded.fileNames);
  const fileVersions = new Map<string, number>();
  const dirtyBuffers = new Map<string, DirtyBuffer>();

  for (const f of projectFiles) {
    fileVersions.set(normalizeLookupKey(f), 1);
  }

  const state: WorkspaceTsState = {
    rootDir: resolvedRoot,
    tsRoot,
    service: null as unknown as ts.LanguageService,
    options: loaded.options,
    projectFiles,
    fileVersions,
    dirtyBuffers,
    configPath: loaded.configPath,
    configMtimeMs: loaded.configMtimeMs,
    lastUsedAt: Date.now(),
  };

  const tsLibDir = getTsLibDir();

  const resolveDefaultLib = (options: ts.CompilerOptions): string => {
    const libName = ts.getDefaultLibFileName(options);
    const candidate = path.join(tsLibDir, libName);
    if (ts.sys.fileExists(candidate)) return toTsPath(candidate);
    const fallback = path.join(tsLibDir, "lib.d.ts");
    if (ts.sys.fileExists(fallback)) return toTsPath(fallback);
    return toTsPath(ts.getDefaultLibFilePath(options));
  };

  const host: ts.LanguageServiceHost = {
    getCompilationSettings: () => state.options,
    getScriptFileNames: () => Array.from(state.projectFiles),
    getScriptVersion: (fileName) => {
      const k = normalizeLookupKey(fileName);
      const dirty = state.dirtyBuffers.get(k);
      if (dirty) return `dirty-${dirty.version}`;
      return String(state.fileVersions.get(k) ?? 1);
    },
    getScriptSnapshot: (fileName) => {
      const k = normalizeLookupKey(fileName);
      const dirty = state.dirtyBuffers.get(k);
      if (dirty) {
        return ts.ScriptSnapshot.fromString(dirty.content);
      }
      try {
        const text = fs.readFileSync(fileName, "utf8");
        return ts.ScriptSnapshot.fromString(text);
      } catch {
        return undefined;
      }
    },
    getCurrentDirectory: () => state.tsRoot,
    getDefaultLibFileName: resolveDefaultLib,
    fileExists: (fileName) => {
      const k = normalizeLookupKey(fileName);
      if (state.dirtyBuffers.has(k)) return true;
      return ts.sys.fileExists(fileName);
    },
    readFile: (fileName, encoding) => {
      const k = normalizeLookupKey(fileName);
      const dirty = state.dirtyBuffers.get(k);
      if (dirty) return dirty.content;
      return ts.sys.readFile(fileName, encoding);
    },
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
    realpath: ts.sys.realpath,
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
  };

  state.service = ts.createLanguageService(host, getDocumentRegistry());
  pool.set(key, state);
  return state;
}

function ensureFileRegistered(
  state: WorkspaceTsState,
  relOrAbs: string,
): { absPath: string; tsPath: string; relPosix: string } | null {
  const abs = resolveInsideWorkspace(state.rootDir, relOrAbs);
  if (!abs) return null;
  const tsPath = toTsPath(abs);
  const key = normalizeLookupKey(abs);

  let registered = false;
  for (const existing of state.projectFiles) {
    if (normalizeLookupKey(existing) === key) {
      registered = true;
      break;
    }
  }
  if (!registered && isTsSupportedFile(abs)) {
    state.projectFiles.add(tsPath);
    if (!state.fileVersions.has(key)) {
      state.fileVersions.set(key, 1);
    }
  }

  const rel = path.relative(state.rootDir, abs).split(path.sep).join("/");
  return { absPath: abs, tsPath, relPosix: rel };
}

function safePosition(sourceFile: ts.SourceFile, line: number, col: number): number {
  const lineStarts = sourceFile.getLineStarts();
  if (lineStarts.length === 0) return 0;
  const zeroLine = Math.max(0, Math.min(lineStarts.length - 1, Math.floor(line) - 1));
  const lineStart = lineStarts[zeroLine];
  const nextLineStart =
    zeroLine + 1 < lineStarts.length ? lineStarts[zeroLine + 1] : sourceFile.text.length;
  // Clamp column within the line (allowing cursor right at newline).
  const maxChar = Math.max(0, nextLineStart - lineStart);
  const zeroCol = Math.max(0, Math.min(maxChar, Math.floor(col) - 1));
  return lineStart + zeroCol;
}

function spanToRange(sourceFile: ts.SourceFile, start: number, length: number): LspRange {
  const safeStart = Math.max(0, Math.min(sourceFile.text.length, start));
  const safeEnd = Math.max(safeStart, Math.min(sourceFile.text.length, safeStart + Math.max(0, length)));
  const s = sourceFile.getLineAndCharacterOfPosition(safeStart);
  const e = sourceFile.getLineAndCharacterOfPosition(safeEnd);
  return {
    startLine: s.line + 1,
    startCol: s.character + 1,
    endLine: e.line + 1,
    endCol: e.character + 1,
  };
}

function mapDiagnosticSeverity(cat: ts.DiagnosticCategory): LspSeverity {
  switch (cat) {
    case ts.DiagnosticCategory.Error:
      return "error";
    case ts.DiagnosticCategory.Warning:
      return "warning";
    case ts.DiagnosticCategory.Suggestion:
      return "hint";
    case ts.DiagnosticCategory.Message:
    default:
      return "info";
  }
}

function extractLinePreview(
  state: WorkspaceTsState,
  fileName: string,
  lineOneBased: number,
  sourceFile?: ts.SourceFile,
): string | undefined {
  let text = sourceFile?.text;
  if (text === undefined) {
    const dirty = state.dirtyBuffers.get(normalizeLookupKey(fileName));
    if (dirty) {
      text = dirty.content;
    } else {
      try {
        text = fs.readFileSync(fileName, "utf8");
      } catch {
        return undefined;
      }
    }
  }
  const lines = text.split(/\r?\n/);
  const raw = lines[lineOneBased - 1];
  return raw !== undefined ? raw.trim().slice(0, 200) : undefined;
}

function mapScriptElementKind(kind: ts.ScriptElementKind): string {
  switch (kind) {
    case ts.ScriptElementKind.functionElement:
    case ts.ScriptElementKind.localFunctionElement:
      return "function";
    case ts.ScriptElementKind.memberFunctionElement:
    case ts.ScriptElementKind.constructSignatureElement:
    case ts.ScriptElementKind.callSignatureElement:
      return "method";
    case ts.ScriptElementKind.classElement:
    case ts.ScriptElementKind.localClassElement:
      return "class";
    case ts.ScriptElementKind.interfaceElement:
      return "interface";
    case ts.ScriptElementKind.typeElement:
    case ts.ScriptElementKind.typeParameterElement:
      return "type";
    case ts.ScriptElementKind.enumElement:
      return "enum";
    case ts.ScriptElementKind.enumMemberElement:
      return "enumMember";
    case ts.ScriptElementKind.constElement:
      return "const";
    case ts.ScriptElementKind.letElement:
    case ts.ScriptElementKind.variableElement:
    case ts.ScriptElementKind.localVariableElement:
      return "variable";
    case ts.ScriptElementKind.memberVariableElement:
    case ts.ScriptElementKind.memberGetAccessorElement:
    case ts.ScriptElementKind.memberSetAccessorElement:
      return "property";
    case ts.ScriptElementKind.moduleElement:
    case ts.ScriptElementKind.externalModuleName:
      return "module";
    case ts.ScriptElementKind.keyword:
      return "keyword";
    case ts.ScriptElementKind.alias:
      return "export";
    default:
      return String(kind || "variable");
  }
}

export function updateBuffer(
  workspaceRoot: string,
  relOrAbsPath: string,
  content: string,
): boolean {
  if (!isTsSupportedFile(relOrAbsPath)) return false;
  const state = getOrCreateWorkspaceState(workspaceRoot);
  const info = ensureFileRegistered(state, relOrAbsPath);
  if (!info) return false;
  const key = normalizeLookupKey(info.absPath);
  const prev = state.dirtyBuffers.get(key);
  if (prev && prev.content === content) return true;
  state.dirtyBuffers.set(key, {
    fileName: info.tsPath,
    content,
    version: (prev?.version ?? 0) + 1,
  });
  return true;
}

export function clearBuffer(workspaceRoot: string, relOrAbsPath: string): void {
  const resolvedRoot = path.resolve(workspaceRoot);
  const state = getServicePool().get(normalizeLookupKey(resolvedRoot));
  if (!state) return;
  const abs = resolveInsideWorkspace(resolvedRoot, relOrAbsPath);
  if (!abs) return;
  const key = normalizeLookupKey(abs);
  if (state.dirtyBuffers.delete(key)) {
    state.fileVersions.set(key, (state.fileVersions.get(key) ?? 1) + 1);
  }
}

export function notifyFileChanged(
  workspaceRoot: string,
  relOrAbsPath: string,
  event: "add" | "change" | "delete" | "rename",
): void {
  const resolvedRoot = path.resolve(workspaceRoot);
  const state = getServicePool().get(normalizeLookupKey(resolvedRoot));
  if (!state) return;

  const abs = resolveInsideWorkspace(resolvedRoot, relOrAbsPath);
  if (!abs) return;

  const base = path.basename(abs).toLowerCase();
  if (base === "tsconfig.json" || base === "jsconfig.json" || base === "package.json") {
    disposeTsService(resolvedRoot);
    return;
  }

  const key = normalizeLookupKey(abs);
  const tsFile = toTsPath(abs);
  if (event === "delete") {
    for (const existing of state.projectFiles) {
      if (normalizeLookupKey(existing) === key) {
        state.projectFiles.delete(existing);
      }
    }
    state.dirtyBuffers.delete(key);
    state.fileVersions.set(key, (state.fileVersions.get(key) ?? 1) + 1);
    return;
  }

  if (isTsSupportedFile(abs)) {
    if (!state.dirtyBuffers.has(key)) {
      state.projectFiles.add(tsFile);
    }
    state.fileVersions.set(key, (state.fileVersions.get(key) ?? 1) + 1);
  }
}

export function disposeTsService(workspaceRoot: string): void {
  const key = normalizeLookupKey(workspaceRoot);
  const pool = getServicePool();
  const state = pool.get(key);
  if (!state) return;
  pool.delete(key);
  try {
    state.service.dispose();
  } catch {
    /* ignore */
  }
}

function collectDiagnosticsForFile(
  state: WorkspaceTsState,
  tsFilePath: string,
  relPosix: string,
  maxItems: number,
): LspDiagnostic[] {
  const program = state.service.getProgram();
  const sf = program?.getSourceFile(tsFilePath);
  if (!sf) return [];

  const ext = path.extname(tsFilePath).toLowerCase();
  const isPlainJs = ext === ".js" || ext === ".jsx" || ext === ".mjs" || ext === ".cjs";
  const hasTsCheck = /^\s*\/\/\s*@ts-check\b/m.test(sf.text.slice(0, 512));
  const checkSemantic = !isPlainJs || Boolean(state.options.checkJs) || hasTsCheck;

  const raw: ts.Diagnostic[] = [
    ...state.service.getSyntacticDiagnostics(tsFilePath),
    ...(checkSemantic ? state.service.getSemanticDiagnostics(tsFilePath) : []),
  ];

  const out: LspDiagnostic[] = [];
  for (const d of raw) {
    if (out.length >= maxItems) break;
    const start = d.start ?? 0;
    const len = d.length ?? 0;
    const range = spanToRange(sf, start, len);
    out.push({
      path: relPosix,
      line: range.startLine,
      col: range.startCol,
      endLine: range.endLine,
      endCol: range.endCol,
      severity: mapDiagnosticSeverity(d.category),
      code: d.code,
      source: "ts",
      message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
    });
  }
  return out;
}

export function getDiagnostics(
  workspaceRoot: string,
  relPath?: string,
): { diagnostics: LspDiagnostic[]; truncated: boolean } {
  const state = getOrCreateWorkspaceState(workspaceRoot);

  if (relPath) {
    if (!isTsSupportedFile(relPath)) {
      return { diagnostics: [], truncated: false };
    }
    const info = ensureFileRegistered(state, relPath);
    if (!info) return { diagnostics: [], truncated: false };
    const diags = collectDiagnosticsForFile(
      state,
      info.tsPath,
      info.relPosix,
      MAX_DIAGNOSTICS_PER_FILE,
    );
    return { diagnostics: diags, truncated: diags.length >= MAX_DIAGNOSTICS_PER_FILE };
  }

  // Workspace-wide diagnostics: prioritize dirty open buffers, then project files within time/count budgets.
  const startedAt = Date.now();
  const orderedFiles: string[] = [];
  const seenKeys = new Set<string>();

  for (const dirty of state.dirtyBuffers.values()) {
    const k = normalizeLookupKey(dirty.fileName);
    if (!seenKeys.has(k)) {
      seenKeys.add(k);
      orderedFiles.push(dirty.fileName);
    }
  }
  for (const f of state.projectFiles) {
    const k = normalizeLookupKey(f);
    if (!seenKeys.has(k)) {
      seenKeys.add(k);
      orderedFiles.push(f);
    }
  }

  const allDiags: LspDiagnostic[] = [];
  let truncated = false;
  for (const file of orderedFiles) {
    if (file.endsWith(".d.ts") || file.endsWith(".d.mts") || file.endsWith(".d.cts")) {
      continue;
    }
    if (allDiags.length >= MAX_WORKSPACE_DIAGNOSTICS) {
      truncated = true;
      break;
    }
    if (Date.now() - startedAt > MAX_WORKSPACE_SCAN_MS && allDiags.length > 0) {
      truncated = true;
      break;
    }
    const mapped = toWorkspaceRelPosix(state.rootDir, file);
    if (mapped.external) continue;
    const remaining = MAX_WORKSPACE_DIAGNOSTICS - allDiags.length;
    const perFile = collectDiagnosticsForFile(
      state,
      file,
      mapped.path,
      Math.min(MAX_DIAGNOSTICS_PER_FILE, remaining),
    );
    allDiags.push(...perFile);
  }

  return { diagnostics: allDiags, truncated };
}

export function getHover(
  workspaceRoot: string,
  relPath: string,
  line: number,
  col: number,
): LspHoverResult | null {
  if (!isTsSupportedFile(relPath)) return null;
  const state = getOrCreateWorkspaceState(workspaceRoot);
  const info = ensureFileRegistered(state, relPath);
  if (!info) return null;

  const program = state.service.getProgram();
  const sf = program?.getSourceFile(info.tsPath);
  if (!sf) return null;

  const pos = safePosition(sf, line, col);
  const quick = state.service.getQuickInfoAtPosition(info.tsPath, pos);
  if (!quick) return null;

  const displayString = ts.displayPartsToString(quick.displayParts);
  const documentation = ts.displayPartsToString(quick.documentation);
  const tags = quick.tags?.map((t) => ({
    name: t.name,
    text: ts.displayPartsToString(t.text),
  }));

  const parts: string[] = [];
  if (displayString) parts.push(displayString);
  if (documentation) parts.push(documentation);
  if (tags && tags.length > 0) {
    parts.push(tags.map((t) => (t.text ? `@${t.name} ${t.text}` : `@${t.name}`)).join("\n"));
  }

  return {
    contents: parts.join("\n\n"),
    displayString: displayString || undefined,
    documentation: documentation || undefined,
    tags: tags && tags.length > 0 ? tags : undefined,
    range: spanToRange(sf, quick.textSpan.start, quick.textSpan.length),
  };
}

export function getDefinition(
  workspaceRoot: string,
  relPath: string,
  line: number,
  col: number,
): LspLocation[] {
  if (!isTsSupportedFile(relPath)) return [];
  const state = getOrCreateWorkspaceState(workspaceRoot);
  const info = ensureFileRegistered(state, relPath);
  if (!info) return [];

  const program = state.service.getProgram();
  const sf = program?.getSourceFile(info.tsPath);
  if (!sf) return [];

  const pos = safePosition(sf, line, col);
  const result = state.service.getDefinitionAndBoundSpan(info.tsPath, pos);
  if (!result?.definitions?.length) return [];

  const out: LspLocation[] = [];
  const dedupe = new Set<string>();
  for (const def of result.definitions) {
    const targetSf = program?.getSourceFile(def.fileName);
    const range = targetSf
      ? spanToRange(targetSf, def.textSpan.start, def.textSpan.length)
      : { startLine: 1, startCol: 1, endLine: 1, endCol: 1 };
    const mapped = toWorkspaceRelPosix(state.rootDir, def.fileName);
    const sig = `${mapped.path}:${range.startLine}:${range.startCol}`;
    if (dedupe.has(sig)) continue;
    dedupe.add(sig);
    out.push({
      path: mapped.path,
      line: range.startLine,
      col: range.startCol,
      endLine: range.endLine,
      endCol: range.endCol,
      preview: extractLinePreview(state, def.fileName, range.startLine, targetSf),
      isDefinition: true,
      external: mapped.external,
    });
  }
  return out;
}

export function getReferences(
  workspaceRoot: string,
  relPath: string,
  line: number,
  col: number,
  maxResults = 200,
): LspLocation[] {
  if (!isTsSupportedFile(relPath)) return [];
  const state = getOrCreateWorkspaceState(workspaceRoot);
  const info = ensureFileRegistered(state, relPath);
  if (!info) return [];

  const program = state.service.getProgram();
  const sf = program?.getSourceFile(info.tsPath);
  if (!sf) return [];

  const pos = safePosition(sf, line, col);
  const groups = state.service.findReferences(info.tsPath, pos);
  if (!groups?.length) return [];

  const out: LspLocation[] = [];
  const dedupe = new Set<string>();
  for (const group of groups) {
    for (const ref of group.references) {
      if (out.length >= maxResults) return out;
      const mapped = toWorkspaceRelPosix(state.rootDir, ref.fileName);
      if (mapped.external) continue;
      const targetSf = program?.getSourceFile(ref.fileName);
      const range = targetSf
        ? spanToRange(targetSf, ref.textSpan.start, ref.textSpan.length)
        : { startLine: 1, startCol: 1, endLine: 1, endCol: 1 };
      const sig = `${mapped.path}:${range.startLine}:${range.startCol}`;
      if (dedupe.has(sig)) continue;
      dedupe.add(sig);
      out.push({
        path: mapped.path,
        line: range.startLine,
        col: range.startCol,
        endLine: range.endLine,
        endCol: range.endCol,
        preview: extractLinePreview(state, ref.fileName, range.startLine, targetSf),
        isDefinition: Boolean(ref.isDefinition),
        isWriteAccess: Boolean(ref.isWriteAccess),
        external: false,
      });
    }
  }
  return out;
}

export function getCompletions(
  workspaceRoot: string,
  relPath: string,
  line: number,
  col: number,
  triggerCharacter?: string,
  maxItems = 80,
): LspCompletionsResult {
  if (!isTsSupportedFile(relPath)) return { items: [], isIncomplete: false };
  const state = getOrCreateWorkspaceState(workspaceRoot);
  const info = ensureFileRegistered(state, relPath);
  if (!info) return { items: [], isIncomplete: false };

  const program = state.service.getProgram();
  const sf = program?.getSourceFile(info.tsPath);
  if (!sf) return { items: [], isIncomplete: false };

  const pos = safePosition(sf, line, col);
  const validTrigger =
    triggerCharacter &&
    (triggerCharacter === "." ||
      triggerCharacter === '"' ||
      triggerCharacter === "'" ||
      triggerCharacter === "/" ||
      triggerCharacter === "@" ||
      triggerCharacter === "<")
      ? (triggerCharacter as ts.CompletionsTriggerCharacter)
      : undefined;

  const raw = state.service.getCompletionsAtPosition(info.tsPath, pos, {
    includeCompletionsForModuleExports: true,
    includeCompletionsWithInsertText: true,
    triggerCharacter: validTrigger,
  });

  if (!raw?.entries?.length) return { items: [], isIncomplete: false };

  const sorted = [...raw.entries].sort((a, b) =>
    (a.sortText || a.name).localeCompare(b.sortText || b.name),
  );
  const sliced = sorted.slice(0, maxItems);
  const isIncomplete = raw.isIncomplete || sorted.length > maxItems;

  const items: LspCompletionItem[] = sliced.map((entry, idx) => {
    let detail: string | undefined;
    let documentation: string | undefined;
    if (idx < MAX_COMPLETION_DETAILS) {
      try {
        const d = state.service.getCompletionEntryDetails(
          info.tsPath,
          pos,
          entry.name,
          undefined,
          entry.source,
          undefined,
          entry.data,
        );
        if (d) {
          const disp = ts.displayPartsToString(d.displayParts);
          const docs = ts.displayPartsToString(d.documentation);
          if (disp) detail = disp;
          if (docs) documentation = docs;
        }
      } catch {
        /* ignore detail lookup failure */
      }
    }
    return {
      label: entry.name,
      kind: mapScriptElementKind(entry.kind),
      detail,
      documentation,
      insertText: entry.insertText,
      sortText: entry.sortText,
    };
  });

  return { items, isIncomplete };
}

export function getRenameEdits(
  workspaceRoot: string,
  relPath: string,
  line: number,
  col: number,
  newName: string,
): LspRenameEdit[] {
  if (!isTsSupportedFile(relPath)) return [];
  const state = getOrCreateWorkspaceState(workspaceRoot);
  const info = ensureFileRegistered(state, relPath);
  if (!info) return [];

  const program = state.service.getProgram();
  const sf = program?.getSourceFile(info.tsPath);
  if (!sf) return [];

  const pos = safePosition(sf, line, col);
  const renameInfo = state.service.getRenameInfo(info.tsPath, pos, {
    allowRenameOfImportPath: false,
  });
  if (!renameInfo.canRename) return [];

  const locs = state.service.findRenameLocations(info.tsPath, pos, false, false, {
    providePrefixAndSuffixTextForRename: false,
  });
  if (!locs?.length) return [];

  const byFile = new Map<string, Array<{ range: LspRange; newText: string }>>();
  for (const loc of locs) {
    const mapped = toWorkspaceRelPosix(state.rootDir, loc.fileName);
    if (mapped.external) continue;
    const targetSf = program?.getSourceFile(loc.fileName);
    if (!targetSf) continue;
    const range = spanToRange(targetSf, loc.textSpan.start, loc.textSpan.length);
    const list = byFile.get(mapped.path) ?? [];
    list.push({ range, newText: newName });
    byFile.set(mapped.path, list);
  }

  return Array.from(byFile.entries()).map(([filePath, edits]) => ({
    path: filePath,
    edits,
  }));
}

function convertNavigationItem(
  sf: ts.SourceFile,
  item: ts.NavigationTree,
): LspSymbolNode | null {
  const name = item.text;
  if (!name || name === "<global>") return null;

  const span = item.spans[0];
  const range = span
    ? spanToRange(sf, span.start, span.length)
    : { startLine: 1, startCol: 1, endLine: 1, endCol: 1 };

  const children: LspSymbolNode[] = [];
  if (item.childItems) {
    for (const c of item.childItems) {
      const converted = convertNavigationItem(sf, c);
      if (converted) children.push(converted);
    }
  }

  return {
    name,
    kind: mapScriptElementKind(item.kind),
    line: range.startLine,
    col: range.startCol,
    endLine: range.endLine,
    endCol: range.endCol,
    ...(children.length > 0 ? { children } : {}),
  };
}

/**
 * Extracts hierarchical AST symbols for a TS/JS file using TypeScript's NavigationTree.
 * Standalone content strings work without needing an initialized workspace on disk.
 */
export function getSymbolsFromContent(
  fileName: string,
  content: string,
): LspSymbolNode[] {
  const ext = path.extname(fileName).toLowerCase();
  const scriptKind =
    ext === ".tsx"
      ? ts.ScriptKind.TSX
      : ext === ".jsx"
        ? ts.ScriptKind.JSX
        : ext === ".js" || ext === ".mjs" || ext === ".cjs"
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;

  const sf = ts.createSourceFile(fileName, content, ts.ScriptTarget.ESNext, true, scriptKind);
  const host: ts.LanguageServiceHost = {
    getCompilationSettings: () => defaultCompilerOptions(),
    getScriptFileNames: () => [fileName],
    getScriptVersion: () => "1",
    getScriptSnapshot: (f) =>
      f === fileName ? ts.ScriptSnapshot.fromString(content) : undefined,
    getCurrentDirectory: () => ".",
    getDefaultLibFileName: () => "lib.d.ts",
    fileExists: (f) => f === fileName,
    readFile: (f) => (f === fileName ? content : undefined),
  };
  const service = ts.createLanguageService(host);
  try {
    const tree = service.getNavigationTree(fileName);
    if (!tree?.childItems) return [];
    const nodes: LspSymbolNode[] = [];
    for (const child of tree.childItems) {
      const converted = convertNavigationItem(sf, child);
      if (converted) nodes.push(converted);
    }
    return nodes;
  } finally {
    service.dispose();
  }
}

export function getWorkspaceFileSymbols(
  workspaceRoot: string,
  relPath: string,
): LspSymbolNode[] {
  if (!isTsSupportedFile(relPath)) return [];
  const state = getOrCreateWorkspaceState(workspaceRoot);
  const info = ensureFileRegistered(state, relPath);
  if (!info) return [];
  const sf = state.service.getProgram()?.getSourceFile(info.tsPath);
  if (!sf) return [];
  const tree = state.service.getNavigationTree(info.tsPath);
  if (!tree?.childItems) return [];
  const nodes: LspSymbolNode[] = [];
  for (const child of tree.childItems) {
    const converted = convertNavigationItem(sf, child);
    if (converted) nodes.push(converted);
  }
  return nodes;
}

/**
 * Formats TS/JS/TSX/JSX content cleanly via TypeScript's built-in LanguageService formatter.
 */
export function formatTsContent(fileName: string, content: string): string {
  const ext = path.extname(fileName).toLowerCase();
  const scriptKind =
    ext === ".tsx"
      ? ts.ScriptKind.TSX
      : ext === ".jsx"
        ? ts.ScriptKind.JSX
        : ext === ".js" || ext === ".mjs" || ext === ".cjs"
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;

  const host: ts.LanguageServiceHost = {
    getCompilationSettings: () => defaultCompilerOptions(),
    getScriptFileNames: () => [fileName],
    getScriptVersion: () => "1",
    getScriptSnapshot: (f) =>
      f === fileName ? ts.ScriptSnapshot.fromString(content) : undefined,
    getCurrentDirectory: () => ".",
    getDefaultLibFileName: () => "lib.d.ts",
    fileExists: (f) => f === fileName,
    readFile: (f) => (f === fileName ? content : undefined),
    getScriptKind: () => scriptKind,
    getNewLine: () => "\n",
  };
  const service = ts.createLanguageService(host);
  try {
    const edits = service.getFormattingEditsForDocument(fileName, {
      indentSize: 2,
      tabSize: 2,
      convertTabsToSpaces: true,
      newLineCharacter: "\n",
      indentStyle: ts.IndentStyle.Smart,
      insertSpaceAfterCommaDelimiter: true,
      insertSpaceAfterSemicolonInForStatements: true,
      insertSpaceBeforeAndAfterBinaryOperators: true,
      insertSpaceAfterKeywordsInControlFlowStatements: true,
      insertSpaceAfterFunctionKeywordForAnonymousFunctions: true,
      insertSpaceAfterOpeningAndBeforeClosingNonemptyBraces: true,
      placeOpenBraceOnNewLineForFunctions: false,
      placeOpenBraceOnNewLineForControlBlocks: false,
      trimTrailingWhitespace: true,
    });
    if (!edits.length) return content;
    let out = content;
    // Apply reverse-sorted edits so earlier spans don't shift later indices.
    const sorted = [...edits].sort((a, b) => b.span.start - a.span.start);
    for (const edit of sorted) {
      out =
        out.slice(0, edit.span.start) +
        edit.newText +
        out.slice(edit.span.start + edit.span.length);
    }
    return out;
  } finally {
    service.dispose();
  }
}
