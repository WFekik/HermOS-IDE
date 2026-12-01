import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import path from "node:path";

const { statMock, existsSyncMock, parseRealViewMock, extractTextMock, safePathMock } = vi.hoisted(() => ({
  statMock: vi.fn(),
  existsSyncMock: vi.fn(),
  parseRealViewMock: vi.fn(),
  extractTextMock: vi.fn(),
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

vi.mock("@/lib/office/ooxml-viewer", () => ({
  parseOfficeRealView: parseRealViewMock,
  extractOfficeText: extractTextMock,
}));

vi.mock("fs", () => ({
  existsSync: existsSyncMock,
  default: { existsSync: existsSyncMock },
}));

vi.mock("fs/promises", () => ({
  stat: statMock,
  readdir: vi.fn().mockResolvedValue([]),
  default: {
    stat: statMock,
    readdir: vi.fn().mockResolvedValue([]),
  },
}));

import { GET } from "./route";

describe("GET /api/office/document", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    safePathMock.mockImplementation((_uid: string, _ws: string, rel: string) =>
      path.join("C:/ws", rel),
    );
    existsSyncMock.mockReturnValue(true);
  });

  it("returns 400 when path is missing and 404 when document is absent", async () => {
    const missingPathRes = await GET(
      new NextRequest("http://127.0.0.1:3000/api/office/document"),
    );
    expect(missingPathRes.status).toBe(400);

    existsSyncMock.mockReturnValueOnce(false);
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

  it("parses bounded office documents and returns realView", async () => {
    statMock.mockResolvedValueOnce({
      isFile: () => true,
      size: 2048,
      mtimeMs: 5000,
    });
    parseRealViewMock.mockResolvedValueOnce({
      kind: "docx",
      pageSetup: { widthPt: 612, heightPt: 792, marginTopPt: 72, marginRightPt: 72, marginBottomPt: 72, marginLeftPt: 72 },
      blocks: [],
      mediaCount: 0,
    });
    extractTextMock.mockResolvedValueOnce({ type: "docx", text: "Hello Doc" });

    const res = await GET(
      new NextRequest("http://127.0.0.1:3000/api/office/document?path=docs/report.docx"),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.document.size).toBe(2048);
    expect(body.document.fallbackText).toBe("Hello Doc");
    expect(body.document.realView.kind).toBe("docx");
  });
});
