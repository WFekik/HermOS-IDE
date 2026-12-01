import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import fs from "fs/promises";
import os from "os";
import path from "path";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  withRateLimit: vi.fn(),
  getActiveWorkspace: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  requireUser: () => mocks.requireUser(),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: (...args: unknown[]) => mocks.withRateLimit(...args),
}));

vi.mock("@/lib/workspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/workspace")>();
  return {
    ...actual,
    getActiveWorkspace: (...args: unknown[]) => mocks.getActiveWorkspace(...args),
    ensureDefaultWorkspace: (...args: unknown[]) => mocks.getActiveWorkspace(...args),
  };
});

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    ...actual,
    spawn: (...args: unknown[]) => mocks.spawn(...args),
  };
});

import { POST } from "./route";

describe("POST /api/workspace/format", () => {
  let wsRoot = "";

  beforeEach(async () => {
    vi.clearAllMocks();
    wsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-format-test-"));
    mocks.requireUser.mockResolvedValue({ id: "fmt-user", email: "fmt@hermos.local" });
    mocks.withRateLimit.mockResolvedValue(null);
    mocks.getActiveWorkspace.mockResolvedValue({ id: "ws-1", name: "ws", rootDir: wsRoot });
  });

  afterEach(async () => {
    if (wsRoot) {
      await fs.rm(wsRoot, { recursive: true, force: true }).catch(() => {});
      wsRoot = "";
    }
  });

  it("returns 401 when unauthenticated", async () => {
    mocks.requireUser.mockRejectedValueOnce(new Error("Unauthorized"));
    const req = new NextRequest("http://127.0.0.1:3000/api/workspace/format", {
      method: "POST",
      body: JSON.stringify({ path: "a.ts", content: "const x = 1;\n" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(401);
  });

  it("rejects paths with unsafe shell metacharacters to prevent cmd.exe injection", async () => {
    const req = new NextRequest("http://127.0.0.1:3000/api/workspace/format", {
      method: "POST",
      body: JSON.stringify({ path: "evil&calc.ts", content: "const x=1;\n" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("skips cmd.exe shim when path contains parentheses and falls back to embedded TS formatter", async () => {
    await fs.mkdir(path.join(wsRoot, "node_modules", ".bin"), { recursive: true });
    await fs.writeFile(path.join(wsRoot, "node_modules", ".bin", "prettier.cmd"), "@echo off\n");

    const req = new NextRequest("http://127.0.0.1:3000/api/workspace/format", {
      method: "POST",
      body: JSON.stringify({ path: "app/(group)/page.ts", content: "const x=1+2;\n" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.formatter).toBe("typescript");
    expect(body.newContent).toContain("const x = 1 + 2;");
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("returns HTTP 422 instead of 200 on invalid JSON input", async () => {
    const req = new NextRequest("http://127.0.0.1:3000/api/workspace/format", {
      method: "POST",
      body: JSON.stringify({ path: "broken.json", content: "{ invalid json" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.error).toBe("Invalid JSON");
    expect(body.detail).toBeTruthy();
  });

  it("formats valid JSON and detects unchanged files", async () => {
    const req1 = new NextRequest("http://127.0.0.1:3000/api/workspace/format", {
      method: "POST",
      body: JSON.stringify({ path: "data.json", content: '{"a":1,"b":2}' }),
    });
    const res1 = await POST(req1);
    expect(res1.status).toBe(200);
    const json1 = await res1.json();
    expect(json1.formatter).toBe("json");
    expect(json1.newContent).toBe('{\n  "a": 1,\n  "b": 2\n}\n');

    const req2 = new NextRequest("http://127.0.0.1:3000/api/workspace/format", {
      method: "POST",
      body: JSON.stringify({ path: "data.json", content: '{\n  "a": 1,\n  "b": 2\n}\n' }),
    });
    const res2 = await POST(req2);
    expect(res2.status).toBe(200);
    const json2 = await res2.json();
    expect(json2.unchanged).toBe(true);
  });
});
