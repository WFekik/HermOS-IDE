import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const { requireUserMock } = vi.hoisted(() => ({
  requireUserMock: vi.fn(),
}));

vi.mock("@/lib/session", () => ({ requireUser: requireUserMock }));
vi.mock("@/lib/db", () => ({
  db: {
    workspace: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    user: { update: vi.fn() },
    $transaction: vi.fn(),
  },
}));
vi.mock("@/lib/redis", () => ({
  isRedisReady: () => false,
  getRedis: () => null,
  closeRedis: () => {},
}));
vi.mock("@/lib/workspace", () => ({
  invalidateRootDirCache: vi.fn(),
  invalidateResolvedWsCache: vi.fn(),
  sanitizeWsName: (n: string) => n,
}));

import { POST } from "./route";

function makeReq() {
  return new NextRequest("http://localhost/api/workspace/from-folder", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "C:\\some\\project" }),
  });
}

describe("POST /api/workspace/from-folder kill switch", () => {
  const original = process.env.HERMOS_ALLOW_FROM_FOLDER;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.HERMOS_ALLOW_FROM_FOLDER;
  });

  afterEach(() => {
    if (original === undefined) delete process.env.HERMOS_ALLOW_FROM_FOLDER;
    else process.env.HERMOS_ALLOW_FROM_FOLDER = original;
  });

  it("blocks with 403 when HERMOS_ALLOW_FROM_FOLDER=false, before auth", async () => {
    process.env.HERMOS_ALLOW_FROM_FOLDER = "false";

    const res = await POST(makeReq());

    expect(res.status).toBe(403);
    expect(await res.text()).toContain("disabled on this deployment");
    expect(requireUserMock).not.toHaveBeenCalled();
  });

  it("allows the request through to auth when the variable is unset (default)", async () => {
    requireUserMock.mockRejectedValue(new Error("no session"));

    const res = await POST(makeReq());

    expect(res.status).toBe(401);
    expect(requireUserMock).toHaveBeenCalledTimes(1);
  });

  it("allows the request through to auth when explicitly true", async () => {
    process.env.HERMOS_ALLOW_FROM_FOLDER = "true";
    requireUserMock.mockRejectedValue(new Error("no session"));

    const res = await POST(makeReq());

    expect(res.status).toBe(401);
    expect(requireUserMock).toHaveBeenCalledTimes(1);
  });
});
