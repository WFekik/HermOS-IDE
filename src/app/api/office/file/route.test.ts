import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import os from "os";
import path from "path";
import fs from "fs/promises";

let wsRoot = "";

vi.mock("@/lib/session", () => ({
  requireUser: vi.fn().mockResolvedValue({ id: "office-user", role: "user" }),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/workspace", async () => {
  const actual = await vi.importActual<typeof import("@/lib/workspace")>("@/lib/workspace");
  return {
    ...actual,
    resolveWorkspace: vi.fn(async () => ({
      id: "ws-1",
      name: "TestWorkspace",
      rootDir: wsRoot,
      isActive: true,
    })),
    ensureDefaultWorkspace: vi.fn(async () => ({
      id: "ws-1",
      name: "TestWorkspace",
      rootDir: wsRoot,
      isActive: true,
    })),
  };
});

import { GET } from "./route";

describe("/api/office/file", () => {
  let outsideFile = "";

  beforeEach(async () => {
    vi.clearAllMocks();
    wsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-office-file-ws-"));
    outsideFile = path.join(path.dirname(wsRoot), `outside-${Date.now()}.pdf`);
    await fs.writeFile(outsideFile, "%PDF-1.4 secret");
    await fs.writeFile(path.join(wsRoot, "report.pdf"), "%PDF-1.4\n%%EOF\n");
    await fs.writeFile(path.join(wsRoot, "spec.docx"), Buffer.from("PK\x03\x04docx"));
    await fs.writeFile(path.join(wsRoot, ".env"), "SECRET=1");
  });

  afterEach(async () => {
    if (wsRoot) await fs.rm(wsRoot, { recursive: true, force: true });
    if (outsideFile) await fs.rm(outsideFile, { force: true });
  });

  it("rejects path traversal and absolute escapes outside workspace", async () => {
    const relEscape = `../${path.basename(outsideFile)}`;
    const req1 = new NextRequest(
      `http://127.0.0.1:3000/api/office/file?path=${encodeURIComponent(relEscape)}`,
    );
    const res1 = await GET(req1);
    expect(res1.status).toBe(403);

    const req2 = new NextRequest(
      `http://127.0.0.1:3000/api/office/file?path=${encodeURIComponent(outsideFile)}`,
    );
    const res2 = await GET(req2);
    expect(res2.status).toBe(403);
  });

  it("rejects non-office file extensions such as .env", async () => {
    const req = new NextRequest("http://127.0.0.1:3000/api/office/file?path=.env");
    const res = await GET(req);
    expect(res.status).toBe(403);
  });

  it("serves confined .pdf inline with SAMEORIGIN and nosniff headers", async () => {
    const req = new NextRequest("http://127.0.0.1:3000/api/office/file?path=report.pdf");
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toContain("inline");
    expect(res.headers.get("content-disposition")).toContain('filename="report.pdf"');
    expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
    const body = Buffer.from(await res.arrayBuffer()).toString("utf8");
    expect(body).toContain("%PDF-1.4");
  });

  it("serves .docx as attachment when requested or non-pdf", async () => {
    const req = new NextRequest(
      "http://127.0.0.1:3000/api/office/file?path=spec.docx&download=1",
    );
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(res.headers.get("content-disposition")).toContain("attachment");
    expect(res.headers.get("content-disposition")).toContain('filename="spec.docx"');
  });

  it("serves .xlsx and .csv files as attachments with exact spreadsheet MIME types", async () => {
    await fs.writeFile(path.join(wsRoot, "budget.xlsx"), Buffer.from("PK\x03\x04xlsx"));
    await fs.writeFile(path.join(wsRoot, "metrics.csv"), "a,b\n1,2\n", "utf8");

    const xlsxRes = await GET(
      new NextRequest("http://127.0.0.1:3000/api/office/file?path=budget.xlsx"),
    );
    expect(xlsxRes.status).toBe(200);
    expect(xlsxRes.headers.get("content-type")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(xlsxRes.headers.get("content-disposition")).toContain("attachment");

    const csvRes = await GET(
      new NextRequest("http://127.0.0.1:3000/api/office/file?path=metrics.csv"),
    );
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(csvRes.headers.get("content-disposition")).toContain("attachment");
  });

  it("returns 404 for missing office files inside workspace", async () => {
    const req = new NextRequest("http://127.0.0.1:3000/api/office/file?path=missing.pptx");
    const res = await GET(req);
    expect(res.status).toBe(404);
  });

  it("supports ETag 304 conditional requests and HTTP Range 206 partial content for PDFs", async () => {
    const firstRes = await GET(
      new NextRequest("http://127.0.0.1:3000/api/office/file?path=report.pdf"),
    );
    expect(firstRes.status).toBe(200);
    const etag = firstRes.headers.get("etag");
    expect(etag).toBeTruthy();
    expect(firstRes.headers.get("accept-ranges")).toBe("bytes");

    const notModRes = await GET(
      new NextRequest("http://127.0.0.1:3000/api/office/file?path=report.pdf", {
        headers: { "if-none-match": etag! },
      }),
    );
    expect(notModRes.status).toBe(304);

    const rangeRes = await GET(
      new NextRequest("http://127.0.0.1:3000/api/office/file?path=report.pdf", {
        headers: { range: "bytes=0-3" },
      }),
    );
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toMatch(/^bytes 0-3\/\d+$/);
    expect(Buffer.from(await rangeRes.arrayBuffer()).toString("utf8")).toBe("%PDF");

    const badRangeRes = await GET(
      new NextRequest("http://127.0.0.1:3000/api/office/file?path=report.pdf", {
        headers: { range: "bytes=99999-100000" },
      }),
    );
    expect(badRangeRes.status).toBe(416);
  });
});
