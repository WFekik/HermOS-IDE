import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import path from "node:path";

const { statMock, parseRealViewMock, extractPlainTextMock, safePathMock } = vi.hoisted(() => ({
  statMock: vi.fn(),
  parseRealViewMock: vi.fn(),
  extractPlainTextMock: vi.fn(),
  safePathMock: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  requireUser: vi.fn().mockResolvedValue({ id: "u1", role: "user" }),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn().mockResolvedValue(null),
  getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
}));

vi.mock("@/lib/workspace", () => ({
  resolveWorkspace: vi.fn().mockResolvedValue({ name: "default", rootDir: "C:/ws" }),
  ensureDefaultWorkspace: vi.fn().mockResolvedValue({ name: "default", rootDir: "C:/ws" }),
  safePath: safePathMock,
}));

vi.mock("@/lib/office/ooxml-viewer", async () => {
  const actual = await vi.importActual<typeof import("@/lib/office/ooxml-viewer")>(
    "@/lib/office/ooxml-viewer",
  );
  return {
    ...actual,
    parseOfficeRealView: parseRealViewMock,
    extractPlainTextFromRealView: extractPlainTextMock,
  };
});

vi.mock("@/lib/office/libreoffice", () => ({
  renderOfficePagesToPng: vi.fn().mockResolvedValue({
    ok: true,
    method: "pdftoppm",
    libreOfficeAvailable: true,
    pdfRasterizerAvailable: true,
    totalPagesHint: 1,
    pages: [{ pageNumber: 1, imagePath: "C:/tmp/page-1.png", widthPx: 100, heightPx: 100, sizeBytes: 12 }],
  }),
}));

vi.mock("fs/promises", () => {
  const mkdtemp = vi.fn().mockResolvedValue("C:/tmp/render-dir");
  const readFile = vi.fn().mockResolvedValue(Buffer.from("fake-png-bytes"));
  const rm = vi.fn().mockResolvedValue(undefined);
  const readdir = vi.fn().mockResolvedValue([]);
  return {
    stat: statMock,
    readdir,
    mkdtemp,
    readFile,
    rm,
    default: {
      stat: statMock,
      readdir,
      mkdtemp,
      readFile,
      rm,
    },
  };
});

import { GET } from "./route";

describe("GET /api/office/document", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    safePathMock.mockImplementation((_uid: string, _ws: string, rel: string) =>
      path.join("C:/ws", rel),
    );
  });

  it("returns 400 when path is missing and 404 when document is absent", async () => {
    const missingPathRes = await GET(
      new NextRequest("http://127.0.0.1:3000/api/office/document"),
    );
    expect(missingPathRes.status).toBe(400);

    statMock.mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    const notFoundRes = await GET(
      new NextRequest("http://127.0.0.1:3000/api/office/document?path=missing.docx"),
    );
    expect(notFoundRes.status).toBe(404);
  });

  it("rejects office files exceeding MAX_OFFICE_FILE_BYTES (100MB) with 413 before parseOfficeRealView", async () => {
    statMock.mockResolvedValueOnce({
      isFile: () => true,
      size: 100 * 1024 * 1024 + 1,
      mtimeMs: 1000,
    });

    const res = await GET(
      new NextRequest("http://127.0.0.1:3000/api/office/document?path=huge.docx"),
    );
    expect(res.status).toBe(413);
    expect(parseRealViewMock).not.toHaveBeenCalled();
  });

  it("parses bounded office documents once, derives optional text without double parsing, and supports ETag 304", async () => {
    statMock.mockResolvedValue({
      isFile: () => true,
      size: 2048,
      mtimeMs: 5000,
    });
    parseRealViewMock.mockResolvedValue({
      kind: "docx",
      pageSetup: { widthPt: 612, heightPt: 792, marginTopPt: 72, marginRightPt: 72, marginBottomPt: 72, marginLeftPt: 72 },
      blocks: [],
      mediaCount: 0,
    });
    extractPlainTextMock.mockReturnValue("Hello Doc");

    const res = await GET(
      new NextRequest("http://127.0.0.1:3000/api/office/document?path=docs/report.docx&includeText=1"),
    );
    expect(res.status).toBe(200);
    const etag = res.headers.get("etag");
    expect(etag).toBeTruthy();
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.document.size).toBe(2048);
    expect(body.document.fallbackText).toBe("Hello Doc");
    expect(body.document.realView.kind).toBe("docx");
    expect(parseRealViewMock).toHaveBeenCalledTimes(1);

    // Conditional request with matching ETag returns 304 without re-parsing
    const notModRes = await GET(
      new NextRequest("http://127.0.0.1:3000/api/office/document?path=docs/report.docx&includeText=1", {
        headers: { "if-none-match": etag! },
      }),
    );
    expect(notModRes.status).toBe(304);
    expect(parseRealViewMock).toHaveBeenCalledTimes(1);
  });

  it("supports windowed spreadsheet responses and action=sheet-window slices", async () => {
    statMock.mockResolvedValue({
      isFile: () => true,
      size: 4096,
      mtimeMs: 9000,
    });
    const bigCells = Array.from({ length: 600 }, (_, i) => ({
      row: i + 1,
      col: 1,
      ref: `A${i + 1}`,
      raw: `Row ${i + 1}`,
      valueType: "string" as const,
      formattedValue: `Row ${i + 1}`,
    }));
    parseRealViewMock.mockResolvedValue({
      kind: "xlsx",
      format: "xlsx",
      activeSheetIndex: 0,
      sheets: [
        {
          name: "BigSheet",
          index: 0,
          state: "visible",
          rowCount: 600,
          colCount: 1,
          formulaCount: 0,
          showGridLines: true,
          frozenRows: 1,
          frozenCols: 0,
          colWidthsPx: {},
          rowHeightsPx: {},
          hiddenRows: [],
          merges: [],
          cells: bigCells,
        },
        {
          name: "Second",
          index: 1,
          state: "visible",
          rowCount: 50,
          colCount: 1,
          formulaCount: 0,
          showGridLines: true,
          frozenRows: 0,
          frozenCols: 0,
          colWidthsPx: {},
          rowHeightsPx: {},
          hiddenRows: [],
          merges: [],
          cells: [{ row: 1, col: 1, ref: "A1", raw: "S2", valueType: "string", formattedValue: "S2" }],
        },
      ],
    });

    const winRes = await GET(
      new NextRequest("http://127.0.0.1:3000/api/office/document?path=big.xlsx&windowed=1&windowSize=100"),
    );
    expect(winRes.status).toBe(200);
    const winBody = await winRes.json();
    expect(winBody.document.realView.sheets[0].cells).toHaveLength(100);
    expect(winBody.document.realView.sheets[0].window).toMatchObject({
      rowStart: 1,
      rowEnd: 100,
      totalRows: 600,
      hasMore: true,
      deferred: false,
    });
    expect(winBody.document.realView.sheets[1].cells).toHaveLength(0);
    expect(winBody.document.realView.sheets[1].window).toMatchObject({ deferred: true });

    const sliceRes = await GET(
      new NextRequest(
        "http://127.0.0.1:3000/api/office/document?path=big.xlsx&action=sheet-window&sheetIndex=0&rowStart=201&rowEnd=250",
      ),
    );
    expect(sliceRes.status).toBe(200);
    const sliceBody = await sliceRes.json();
    // Includes frozen row 1 + rows 201..250
    expect(sliceBody.cells).toHaveLength(51);
    expect(sliceBody.cells[0].row).toBe(1);
    expect(sliceBody.cells[1].row).toBe(201);
    expect(sliceBody.cells[50].row).toBe(250);

    const renderRes = await GET(
      new NextRequest("http://127.0.0.1:3000/api/office/document?path=big.xlsx&action=render-pages&maxPages=2"),
    );
    expect(renderRes.status).toBe(200);
    const renderBody = await renderRes.json();
    expect(typeof renderBody.ok).toBe("boolean");
    expect(typeof renderBody.method).toBe("string");
    expect(Array.isArray(renderBody.renderedPages)).toBe(true);
  });
});
