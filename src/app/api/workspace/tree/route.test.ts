import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import path from "path";
import { NextRequest } from "next/server";

const DIRS = vi.hoisted(() => {
  const base = `${process.env.TEMP || process.env.TMPDIR || "/tmp"}/hermos-ws-tree-${process.pid}`;
  return { base, workspace: `${base}/workspace` };
});

vi.mock("@/lib/session", () => ({
  requireUser: async () => ({ id: "user-1", email: "test@hermos.local" }),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: async () => null,
  RATE_LIMITS: { terminal: { capacity: 100, refillPerSec: 100 } },
}));

vi.mock("@/lib/workspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/workspace")>();
  return {
    ...actual,
    getActiveWorkspace: async () => ({ id: "ws-1", name: "ws", rootDir: DIRS.workspace }),
    ensureDefaultWorkspace: async () => ({ id: "ws-1", name: "ws", rootDir: DIRS.workspace }),
  };
});

import { GET } from "./route";

describe("GET /api/workspace/tree — conditional caching", () => {
  beforeAll(async () => {
    await fs.mkdir(path.join(DIRS.workspace, "src"), { recursive: true });
    await fs.writeFile(path.join(DIRS.workspace, "src", "index.ts"), "export {};\n");
  });

  afterAll(async () => {
    await fs.rm(DIRS.base, { recursive: true, force: true });
  });

  it("returns ETag and 304 Not Modified when tree is unchanged, then 200 after mutation", async () => {
    const res1 = await GET(new NextRequest("http://127.0.0.1/api/workspace/tree"));
    expect(res1.status).toBe(200);
    const etag = res1.headers.get("etag");
    expect(etag).toBeTruthy();
    expect(res1.headers.get("cache-control")).toBe("private, no-cache");
    const body1 = await res1.json();
    expect(body1.workspace.id).toBe("ws-1");
    expect(body1.tree.length).toBeGreaterThan(0);

    const res304 = await GET(
      new NextRequest("http://127.0.0.1/api/workspace/tree", {
        headers: { "if-none-match": etag! },
      }),
    );
    expect(res304.status).toBe(304);

    await fs.writeFile(path.join(DIRS.workspace, "src", "added.ts"), "export const x = 1;\n");
    const res2 = await GET(
      new NextRequest("http://127.0.0.1/api/workspace/tree", {
        headers: { "if-none-match": etag! },
      }),
    );
    expect(res2.status).toBe(200);
    expect(res2.headers.get("etag")).not.toBe(etag);
  });
});
