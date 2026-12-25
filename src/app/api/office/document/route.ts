import { NextRequest, NextResponse } from "next/server";
import path from "path";
import os from "os";
import fs from "fs/promises";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { resolveWorkspace, ensureDefaultWorkspace, safePath } from "@/lib/workspace";
import {
  parseOfficeRealView,
  extractPlainTextFromRealView,
  sliceXlsxViewWindow,
  extractXlsxSheetWindow,
  editXlsxWorkbook,
  editPptxDeck,
  type PptxEditOperation,
} from "@/lib/office/ooxml-viewer";
import { inferOfficeDocType, type OfficeDocType } from "@/lib/office/types";
import { renderOfficePagesToPng } from "@/lib/office/libreoffice";
import { apiError, unauthorized, withErrorHandler } from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";

const OFFICE_EXTS = new Set([".pptx", ".docx", ".xlsx", ".xlsm", ".csv", ".tsv", ".pdf"]);
const MAX_OFFICE_FILE_BYTES = 100 * 1024 * 1024;
const MAX_LIST_SCAN_FILES = 500;
const MAX_LIST_RESULTS = 200;
const STAT_BATCH_SIZE = 16;

async function findOfficeFiles(
  dir: string,
  maxDepth = 4,
  currentDepth = 0,
  state: { count: number } = { count: 0 },
): Promise<string[]> {
  if (currentDepth > maxDepth || state.count >= MAX_LIST_SCAN_FILES) return [];
  const results: string[] = [];
  const subdirs: string[] = [];
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (state.count >= MAX_LIST_SCAN_FILES) break;
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === ".git") continue;
      // Skip symlinked entries to avoid cycles / escapes outside the workspace.
      try {
        if (entry.isSymbolicLink()) continue;
      } catch {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        subdirs.push(full);
      } else if (entry.isFile()) {
        state.count++;
        const ext = path.extname(entry.name).toLowerCase();
        if (OFFICE_EXTS.has(ext)) {
          results.push(full);
        }
      }
    }
    if (subdirs.length > 0 && currentDepth < maxDepth && state.count < MAX_LIST_SCAN_FILES) {
      const subResults = await Promise.all(
        subdirs.map((sub) => findOfficeFiles(sub, maxDepth, currentDepth + 1, state)),
      );
      for (const sub of subResults) {
        for (const file of sub) results.push(file);
      }
    }
  } catch {
    /* ignore read errors */
  }
  return results;
}

function jsonWithEtag(
  body: unknown,
  etag: string,
  req: NextRequest,
): Response {
  const ifNoneMatch = req.headers.get("if-none-match");
  if (ifNoneMatch && ifNoneMatch === etag) {
    return new NextResponse(null, {
      status: 304,
      headers: {
        ETag: etag,
        "Cache-Control": "private, max-age=0, must-revalidate",
      },
    });
  }
  return NextResponse.json(body, {
    status: 200,
    headers: {
      ETag: etag,
      "Cache-Control": "private, max-age=0, must-revalidate",
    },
  });
}

function parseOptionalInt(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : undefined;
}

export const GET = withErrorHandler(async (req: NextRequest): Promise<Response> => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }

  const limited = await withRateLimit(req, `office-doc:${user.id}`, {
    capacity: 30,
    refillPerSec: 30 / 60,
  });
  if (limited) return limited;

  const searchParams = req.nextUrl.searchParams;
  const requestedWsId = searchParams.get("workspaceId") || undefined;
  const ws = (await resolveWorkspace(user.id, requestedWsId)) ?? (await ensureDefaultWorkspace(user.id));
  const rootDir = ws.rootDir;
  const action = searchParams.get("action");
  const docPath = searchParams.get("path");

  // 1. List all office documents in workspace
  if (action === "list") {
    const absFiles = await findOfficeFiles(rootDir);
    const docs: Array<{
      path: string;
      relPath: string;
      name: string;
      type: OfficeDocType;
      size: number;
      updatedAt: number;
    }> = [];

    for (let i = 0; i < absFiles.length; i += STAT_BATCH_SIZE) {
      const batch = absFiles.slice(i, i + STAT_BATCH_SIZE);
      const batchStats = await Promise.all(
        batch.map(async (file) => {
          try {
            const stat = await fs.stat(file);
            if (!stat.isFile()) return null;
            const rel = path.relative(rootDir, file).replace(/\\/g, "/");
            return {
              path: rel,
              relPath: rel,
              name: path.basename(file),
              type: inferOfficeDocType(file),
              size: stat.size,
              updatedAt: Math.round(stat.mtimeMs),
            };
          } catch {
            return null;
          }
        }),
      );
      for (const item of batchStats) {
        if (item) docs.push(item);
      }
    }

    // Sort by most recently updated first, cap results so polling stays O(1).
    docs.sort((a, b) => b.updatedAt - a.updatedAt);
    const limitedDocs = docs.slice(0, MAX_LIST_RESULTS);
    const sig = limitedDocs.map((d) => `${d.path}:${d.size}:${d.updatedAt}`).join("|");
    let hash = 2166136261;
    for (let i = 0; i < sig.length; i++) {
      hash ^= sig.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const listEtag = `W/"list-${limitedDocs.length}-${(hash >>> 0).toString(36)}"`;
    return jsonWithEtag({ ok: true, documents: limitedDocs }, listEtag, req);
  }

  // 2. Fetch specific document real OOXML/PDF view (or sheet window slice)
  if (!docPath) {
    return apiError("Missing document path parameter.", 400);
  }

  const abs = safePath(user.id, ws.name, docPath, ws.rootDir);
  if (!abs) {
    return apiError("Document not found.", 404);
  }

  const stat = await Promise.resolve(fs.stat(abs)).catch(() => null);
  if (!stat || !stat.isFile()) {
    return apiError("Document not found.", 404);
  }
  if (stat.size > MAX_OFFICE_FILE_BYTES) {
    return apiError("Office file exceeds maximum preview size.", 413);
  }

  const updatedAt = Math.round(stat.mtimeMs);
  const sheetIndexParam = parseOptionalInt(searchParams.get("sheetIndex"));
  const rowStartParam = parseOptionalInt(searchParams.get("rowStart"));
  const rowEndParam = parseOptionalInt(searchParams.get("rowEnd"));
  const windowSizeParam = parseOptionalInt(searchParams.get("windowSize"));
  const windowedParam = searchParams.get("windowed") === "1";
  const includeTextParam = searchParams.get("includeText") === "1";

  if (action === "render-pages") {
    const maxPages = Math.min(8, Math.max(1, parseOptionalInt(searchParams.get("maxPages")) ?? 4));
    const dpi = Math.min(200, Math.max(72, parseOptionalInt(searchParams.get("dpi")) ?? 120));
    const pageRange = searchParams.get("pageRange") ?? undefined;
    const renderEtag = `W/"render-${stat.size.toString(36)}-${updatedAt.toString(36)}-${maxPages}-${dpi}-${pageRange ?? "all"}"`;
    if (req.headers.get("if-none-match") === renderEtag) {
      return new NextResponse(null, {
        status: 304,
        headers: { ETag: renderEtag, "Cache-Control": "private, max-age=0, must-revalidate" },
      });
    }

    const renderDir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-api-render-"));
    try {
      const rendered = await renderOfficePagesToPng(abs, { outputDir: renderDir, maxPages, dpi, pageRange });
      const pages: Array<{ pageNumber: number; dataUrl: string; widthPx?: number; heightPx?: number; sizeBytes: number }> = [];
      let totalBytes = 0;
      const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
      for (const p of rendered.pages) {
        try {
          const pngBuf = await fs.readFile(p.imagePath);
          if (totalBytes + pngBuf.length > MAX_TOTAL_BYTES) break;
          totalBytes += pngBuf.length;
          pages.push({
            pageNumber: p.pageNumber,
            widthPx: p.widthPx,
            heightPx: p.heightPx,
            sizeBytes: pngBuf.length,
            dataUrl: `data:image/png;base64,${pngBuf.toString("base64")}`,
          });
        } catch {
          // Ignore missing/unreadable page output
        }
      }
      return jsonWithEtag(
        {
          ok: rendered.ok,
          method: rendered.method,
          totalPagesHint: rendered.totalPagesHint,
          renderedPages: pages,
          ...(rendered.error ? { error: rendered.error } : {}),
        },
        renderEtag,
        req,
      );
    } finally {
      await fs.rm(renderDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  if (action === "sheet-window") {
    const sheetIdx = Math.max(0, sheetIndexParam ?? 0);
    const rowStart = Math.max(1, rowStartParam ?? 1);
    const rowEnd = Math.max(rowStart, rowEndParam ?? rowStart + 399);
    const winEtag = `W/"win-${stat.size.toString(36)}-${updatedAt.toString(36)}-${sheetIdx}-${rowStart}-${rowEnd}"`;
    if (req.headers.get("if-none-match") === winEtag) {
      return new NextResponse(null, {
        status: 304,
        headers: { ETag: winEtag, "Cache-Control": "private, max-age=0, must-revalidate" },
      });
    }

    const realView = await parseOfficeRealView(abs);
    if (realView.kind !== "xlsx") {
      return apiError("Sheet windowing is only supported for spreadsheets.", 400);
    }
    const slice = extractXlsxSheetWindow(realView, sheetIdx, rowStart, rowEnd);
    return jsonWithEtag({ ok: true, ...slice }, winEtag, req);
  }

  const docEtag = `W/"doc-${stat.size.toString(36)}-${updatedAt.toString(36)}-${windowedParam ? "w1" : "w0"}-${sheetIndexParam ?? ""}-${rowStartParam ?? ""}-${rowEndParam ?? ""}-${includeTextParam ? "t1" : "t0"}"`;
  if (req.headers.get("if-none-match") === docEtag) {
    return new NextResponse(null, {
      status: 304,
      headers: { ETag: docEtag, "Cache-Control": "private, max-age=0, must-revalidate" },
    });
  }

  const type = inferOfficeDocType(abs);
  const rel = path.relative(rootDir, abs).replace(/\\/g, "/");

  const parsedView = await parseOfficeRealView(abs);
  const realView =
    windowedParam && parsedView.kind === "xlsx"
      ? sliceXlsxViewWindow(parsedView, {
          sheetIndex: sheetIndexParam,
          rowStart: rowStartParam,
          rowEnd: rowEndParam,
          windowSize: windowSizeParam,
        })
      : parsedView;

  let fallbackText: string | undefined;
  if (realView.kind === "pdf" || realView.kind === "error") {
    fallbackText = realView.extractedText;
  } else if (includeTextParam) {
    fallbackText = extractPlainTextFromRealView(parsedView);
  }

  return jsonWithEtag(
    {
      ok: true,
      document: {
        path: rel,
        name: path.basename(abs),
        type,
        size: stat.size,
        updatedAt,
        ...(fallbackText !== undefined ? { fallbackText } : {}),
        realView,
      },
    },
    docEtag,
    req,
  );
});

const OFFICE_WRITE_EXTS = new Set([".xlsx", ".xlsm", ".csv", ".tsv"]);
const PPTX_WRITE_EXTS = new Set([".pptx"]);
const MAX_EDIT_BODY_BYTES = 20 * 1024 * 1024;
const CELL_REF_RE = /^\$?[A-Za-z]{1,3}\$?[1-9]\d{0,6}$/;
const CellValueSchema = z.union([z.string().max(10_000), z.number().finite(), z.boolean(), z.null()]);
const SetCellsOpSchema = z.object({
  type: z.literal("set_cells"),
  sheet: z.string().min(1).max(100).optional(),
  cells: z
    .record(z.string().regex(CELL_REF_RE), CellValueSchema)
    .refine((obj) => Object.keys(obj).length <= 5000, "Too many cells in single edit operation."),
});

const HexColorOpt = z.string().regex(/^#?[0-9a-fA-F]{6}$/).optional();
const AlignOpt = z.enum(["left", "center", "right", "justify"]).optional();
const VAlignOpt = z.enum(["top", "center", "bottom"]).optional();
const DashOpt = z.enum(["solid", "dash", "dot", "dashDot", "lgDash"]).optional();
const PptxOpSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("append_slide"),
    title: z.string().max(500).optional(),
    body: z.array(z.string().max(4000)).max(50).optional(),
    bullets: z.array(z.string().max(1000)).max(50).optional(),
    notes: z.string().max(10_000).optional(),
    layout: z.enum(["title", "content", "blank"]).optional(),
    backgroundColor: HexColorOpt,
    titleColor: HexColorOpt,
    textColor: HexColorOpt,
    fontFamily: z.string().max(100).optional(),
    titleFontSizePt: z.number().min(8).max(120).optional(),
    bodyFontSizePt: z.number().min(6).max(72).optional(),
    italic: z.boolean().optional(),
    align: AlignOpt,
    lineSpacing: z.number().min(0.5).max(4).optional(),
  }),
  z.object({
    type: z.literal("duplicate_slide"),
    slideIndex: z.number().int().min(1).max(500),
    insertAt: z.number().int().min(1).max(500).optional(),
  }),
  z.object({
    type: z.literal("delete_slide"),
    slideIndex: z.number().int().min(1).max(500),
  }),
  z.object({
    type: z.literal("reorder_slide"),
    fromIndex: z.number().int().min(1).max(500),
    toIndex: z.number().int().min(1).max(500),
  }),
  z.object({
    type: z.literal("replace_text"),
    search: z.string().min(1).max(1000),
    replace: z.string().max(4000),
    slideIndex: z.number().int().min(1).max(500).optional(),
    all: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("set_notes"),
    slideIndex: z.number().int().min(1).max(500),
    notes: z.string().max(10_000),
  }),
  z.object({
    type: z.literal("add_shape"),
    slideIndex: z.number().int().min(1).max(500),
    geometry: z
      .enum(["rect", "roundRect", "ellipse", "triangle", "rightArrow", "leftArrow", "upArrow", "downArrow", "diamond", "line"])
      .optional(),
    leftPct: z.number().min(0).max(100),
    topPct: z.number().min(0).max(100),
    widthPct: z.number().min(1).max(100),
    heightPct: z.number().min(1).max(100),
    text: z.string().max(10_000).optional(),
    paragraphs: z.array(z.string().max(4000)).max(200).optional(),
    bullet: z.boolean().optional(),
    bulletChar: z.string().max(4).optional(),
    fillColor: HexColorOpt,
    noFill: z.boolean().optional(),
    borderColor: HexColorOpt,
    noBorder: z.boolean().optional(),
    borderWidthPt: z.number().min(0).max(20).optional(),
    borderDash: DashOpt,
    opacity: z.number().min(0).max(1).optional(),
    rotationDeg: z.number().min(-360).max(360).optional(),
    cornerRadius: z.number().min(0).max(0.5).optional(),
    shadow: z.boolean().optional(),
    textColor: HexColorOpt,
    fontSizePt: z.number().min(4).max(200).optional(),
    bold: z.boolean().optional(),
    italic: z.boolean().optional(),
    underline: z.boolean().optional(),
    strike: z.boolean().optional(),
    letterSpacingPt: z.number().min(-10).max(40).optional(),
    lineSpacing: z.number().min(0.5).max(4).optional(),
    spaceBeforePt: z.number().min(0).max(200).optional(),
    spaceAfterPt: z.number().min(0).max(200).optional(),
    fontFamily: z.string().max(100).optional(),
    align: AlignOpt,
    verticalAlign: VAlignOpt,
  }),
  z.object({
    type: z.literal("update_element"),
    slideIndex: z.number().int().min(1).max(500),
    elementIndex: z.number().int().min(0).max(500),
    text: z.string().max(10_000).optional(),
    paragraphs: z.array(z.string().max(4000)).max(200).optional(),
    bullet: z.boolean().optional(),
    bulletChar: z.string().max(4).optional(),
    leftPct: z.number().min(0).max(100).optional(),
    topPct: z.number().min(0).max(100).optional(),
    widthPct: z.number().min(1).max(100).optional(),
    heightPct: z.number().min(1).max(100).optional(),
    fillColor: HexColorOpt,
    noFill: z.boolean().optional(),
    borderColor: HexColorOpt,
    noBorder: z.boolean().optional(),
    borderWidthPt: z.number().min(0).max(20).optional(),
    borderDash: DashOpt,
    opacity: z.number().min(0).max(1).optional(),
    rotationDeg: z.number().min(-360).max(360).optional(),
    shadow: z.boolean().optional(),
    textColor: HexColorOpt,
    fontSizePt: z.number().min(4).max(200).optional(),
    bold: z.boolean().optional(),
    italic: z.boolean().optional(),
    underline: z.boolean().optional(),
    strike: z.boolean().optional(),
    letterSpacingPt: z.number().min(-10).max(40).optional(),
    lineSpacing: z.number().min(0.5).max(4).optional(),
    spaceBeforePt: z.number().min(0).max(200).optional(),
    spaceAfterPt: z.number().min(0).max(200).optional(),
    fontFamily: z.string().max(100).optional(),
    align: AlignOpt,
    verticalAlign: VAlignOpt,
  }),
  z.object({
    type: z.literal("delete_element"),
    slideIndex: z.number().int().min(1).max(500),
    elementIndex: z.number().int().min(0).max(500),
  }),
  z.object({
    type: z.literal("add_table"),
    slideIndex: z.number().int().min(1).max(500),
    leftPct: z.number().min(0).max(100).optional(),
    topPct: z.number().min(0).max(100).optional(),
    widthPct: z.number().min(1).max(100).optional(),
    heightPct: z.number().min(1).max(100).optional(),
    headers: z.array(z.string().max(500)).min(1).max(20),
    rows: z.array(z.array(z.string().max(2000)).max(20)).max(100),
    headerFill: HexColorOpt,
    zebraFill: HexColorOpt,
    borderColor: HexColorOpt,
    fontSizePt: z.number().min(4).max(72).optional(),
  }),
]);

const SaveOfficeBodySchema = z.object({
  path: z.string().min(1).max(1024),
  workspaceId: z.string().min(1).max(200).optional(),
  expectedUpdatedAt: z.number().int().positive().optional(),
  operations: z.array(z.union([SetCellsOpSchema, PptxOpSchema])).min(1).max(50),
});

export const POST = withErrorHandler(async (req: NextRequest): Promise<Response> => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }

  const limited = await withRateLimit(req, `office-doc-write:${user.id}`, {
    capacity: 30,
    refillPerSec: 30 / 60,
  });
  if (limited) return limited;

  const contentLen = Number.parseInt(req.headers.get("content-length") || "", 10);
  if (Number.isFinite(contentLen) && contentLen > MAX_EDIT_BODY_BYTES) {
    return apiError("Edit request body exceeds size limit.", 413);
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return apiError("Invalid JSON request body.", 400);
  }

  const parsed = SaveOfficeBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiError(parsed.error.issues[0]?.message ?? "Invalid Office edit payload.", 400);
  }

  const { path: docPath, workspaceId, expectedUpdatedAt, operations } = parsed.data;
  if (docPath.includes("\u0000")) {
    return apiError("Invalid path.", 400);
  }

  const ws = (await resolveWorkspace(user.id, workspaceId)) ?? (await ensureDefaultWorkspace(user.id));
  const abs = safePath(user.id, ws.name, docPath, ws.rootDir);
  if (!abs) {
    return apiError("Document not found.", 404);
  }

  const ext = path.extname(abs).toLowerCase();
  const isXlsx = OFFICE_WRITE_EXTS.has(ext);
  const isPptx = PPTX_WRITE_EXTS.has(ext);
  if (!isXlsx && !isPptx) {
    return apiError("Interactive saving is only supported for spreadsheets and presentations (.xlsx, .xlsm, .csv, .tsv, .pptx).", 400);
  }

  const stat = await fs.stat(abs).catch(() => null);
  if (!stat || !stat.isFile()) {
    return apiError("Document not found.", 404);
  }
  if (stat.size > MAX_OFFICE_FILE_BYTES) {
    return apiError("Office file exceeds maximum edit size.", 413);
  }

  const currentUpdatedAt = Math.round(stat.mtimeMs);
  if (expectedUpdatedAt !== undefined && currentUpdatedAt !== expectedUpdatedAt) {
    return apiError(
      "Document was modified on disk (for example by the agent). Reload before saving.",
      409,
    );
  }

  if (isPptx) {
    const pptxOps = operations.filter((op) => op.type !== "set_cells");
    if (pptxOps.length !== operations.length) {
      return apiError("Presentation edits must only contain PPTX operations.", 400);
    }
    const editRes = await editPptxDeck(abs, pptxOps as PptxEditOperation[]);
    const [nextStat, nextView] = await Promise.all([
      fs.stat(abs).catch(() => stat),
      parseOfficeRealView(abs),
    ]);
    return NextResponse.json({
      ok: true,
      updatedAt: Math.round(nextStat.mtimeMs),
      modifiedOps: pptxOps.length,
      summary: editRes,
      realView: nextView,
    });
  }

  const xlsxOps = operations.filter((op) => op.type === "set_cells");
  if (xlsxOps.length !== operations.length) {
    return apiError("Spreadsheet edits must only contain set_cells operations.", 400);
  }
  await editXlsxWorkbook(abs, xlsxOps);
  const nextStat = await fs.stat(abs).catch(() => stat);
  const modifiedCells = xlsxOps.reduce((sum, op) => sum + Object.keys(op.cells).length, 0);

  return NextResponse.json({
    ok: true,
    updatedAt: Math.round(nextStat.mtimeMs),
    modifiedCells,
  });
});
