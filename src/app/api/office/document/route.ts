import { NextRequest, NextResponse } from "next/server";
import path from "path";
import os from "os";
import fs from "fs/promises";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { resolveWorkspace, ensureDefaultWorkspace, safePath } from "@/lib/workspace";
import {
  parseOfficeRealView,
  extractPlainTextFromRealView,
  sliceXlsxViewWindow,
  extractXlsxSheetWindow,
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
