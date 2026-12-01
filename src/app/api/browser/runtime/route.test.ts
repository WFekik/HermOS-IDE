import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  withRateLimit: vi.fn(),
  getBrowserRuntimeStatus: vi.fn(),
  ensureBrowserRuntime: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  requireUser: () => mocks.requireUser(),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: (...args: unknown[]) => mocks.withRateLimit(...args),
}));

vi.mock("@/lib/browser", () => ({
  getBrowserRuntimeStatus: () => mocks.getBrowserRuntimeStatus(),
  ensureBrowserRuntime: () => mocks.ensureBrowserRuntime(),
}));

import { GET, POST } from "./route";

describe("/api/browser/runtime", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "u1", role: "user" });
    mocks.withRateLimit.mockResolvedValue(null);
  });

  it("returns 401 when unauthenticated", async () => {
    mocks.requireUser.mockRejectedValueOnce(new Error("Unauthorized"));
    expect((await GET(new NextRequest("http://127.0.0.1:3000/api/browser/runtime"))).status).toBe(401);
  });

  it("returns runtime status on GET and provisions on POST", async () => {
    const status = { ready: true, source: "system-edge", executablePath: "/edge", managedDir: "/rt", installing: false };
    mocks.getBrowserRuntimeStatus.mockReturnValueOnce(status);
    const getRes = await GET(new NextRequest("http://127.0.0.1:3000/api/browser/runtime"));
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({ status });

    mocks.ensureBrowserRuntime.mockResolvedValueOnce({ ok: true, status });
    const postRes = await POST(
      new NextRequest("http://127.0.0.1:3000/api/browser/runtime", { method: "POST" }),
    );
    expect(postRes.status).toBe(200);
    expect(await postRes.json()).toEqual({ ok: true, status });
  });
});
