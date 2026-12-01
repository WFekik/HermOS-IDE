import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/session", () => ({
  requireUser: vi.fn().mockResolvedValue({ id: "dl-user", role: "user" }),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn().mockResolvedValue(null),
}));

const resolveMock = vi.hoisted(() => vi.fn());
const listMock = vi.hoisted(() => vi.fn());
const downloadMock = vi.hoisted(() => vi.fn());
const copyMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/browser", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/browser")>();
  return {
    ...actual,
    resolveBrowserDownloadPath: resolveMock,
    listBrowserDownloads: listMock,
    browserDownload: downloadMock,
    copyDownloadToWorkspace: copyMock,
  };
});

vi.mock("@/lib/workspace", () => ({
  getActiveWorkspace: vi.fn().mockResolvedValue({ id: "ws-1", rootDir: "/tmp/ws" }),
}));

import { GET as listDownloads, POST as postDownload } from "./route";
import { GET as getDownloadFile } from "./[file]/route";
import os from "os";
import path from "path";
import { writeFile, rm } from "fs/promises";

describe("/api/browser/downloads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("lists downloads for authenticated user", async () => {
    listMock.mockResolvedValue([{ fileName: "report.pdf", sizeBytes: 42, modifiedAt: 1000 }]);
    const req = new NextRequest("http://127.0.0.1:3000/api/browser/downloads");
    const res = await listDownloads(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.downloads).toHaveLength(1);
    expect(json.downloads[0].fileName).toBe("report.pdf");
  });

  it("rejects traversal filenames in GET /api/browser/downloads/[file]", async () => {
    resolveMock.mockResolvedValue({ ok: false, error: "Invalid download filename." });
    const req = new NextRequest("http://127.0.0.1:3000/api/browser/downloads/..%2Fsecret.txt");
    const res = await getDownloadFile(req, { params: Promise.resolve({ file: "..%2Fsecret.txt" }) });
    expect(res.status).toBe(404);
  });

  it("serves confined download file with attachment disposition and nosniff", async () => {
    const tmpFile = path.join(os.tmpdir(), `hermos-dl-test-${Date.now()}.txt`);
    await writeFile(tmpFile, "csv,data");
    try {
      resolveMock.mockResolvedValue({
        ok: true,
        filePath: tmpFile,
        fileName: "export.csv",
      });
      const req = new NextRequest("http://127.0.0.1:3000/api/browser/downloads/export.csv");
      const res = await getDownloadFile(req, { params: Promise.resolve({ file: "export.csv" }) });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toContain('filename="export.csv"');
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await res.text()).toBe("csv,data");
    } finally {
      await rm(tmpFile, { force: true });
    }
  });

  it("triggers browserDownload and copy_to_workspace actions", async () => {
    downloadMock.mockResolvedValue({ ok: true, fileName: "a.zip", path: "/tmp/a.zip", sizeBytes: 10 });
    const req1 = new NextRequest("http://127.0.0.1:3000/api/browser/downloads", {
      method: "POST",
      body: JSON.stringify({ action: "download", target: "@e4" }),
    });
    const res1 = await postDownload(req1);
    expect(res1.status).toBe(200);
    expect((await res1.json()).fileName).toBe("a.zip");

    copyMock.mockResolvedValue({ ok: true, destPath: "downloads/a.zip" });
    const req2 = new NextRequest("http://127.0.0.1:3000/api/browser/downloads", {
      method: "POST",
      body: JSON.stringify({ action: "copy_to_workspace", fileName: "a.zip" }),
    });
    const res2 = await postDownload(req2);
    expect(res2.status).toBe(200);
    expect((await res2.json()).destPath).toBe("downloads/a.zip");
  });

  it("returns HTTP 422 instead of 200 when browserDownload fails", async () => {
    downloadMock.mockResolvedValueOnce({
      ok: false,
      error: "Ref not found",
      snapshot: '- button "Save" [@e2]',
    });
    const req = new NextRequest("http://127.0.0.1:3000/api/browser/downloads", {
      method: "POST",
      body: JSON.stringify({ action: "download", target: "@e1" }),
    });
    const res = await postDownload(req);
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: "Ref not found",
      snapshot: '- button "Save" [@e2]',
    });
  });
});
