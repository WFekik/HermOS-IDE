import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/session", () => ({
  requireUser: vi.fn().mockResolvedValue({ id: "u1", role: "user" }),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn().mockResolvedValue(null),
  getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
}));

const mockStop = vi.hoisted(() => vi.fn(() => true));
vi.mock("@/lib/browser", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/browser")>();
  return { ...actual, stopBrowserControl: mockStop };
});

const mockGetSubagent = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ai/subagents", () => ({
  getSubagent: mockGetSubagent,
}));

const mockConversationFindFirst = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({
  db: {
    conversation: { findFirst: mockConversationFindFirst },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
  },
}));

import { POST as stopPost } from "./route";

function request(body: unknown): NextRequest {
  return new NextRequest("http://127.0.0.1:3000/api/browser/stop", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/browser/stop", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStop.mockReturnValue(true);
  });

  it("stops agent control for an owned conversation scope", async () => {
    mockConversationFindFirst.mockResolvedValueOnce({ id: "c1" });
    const res = await stopPost(request({ sessionKey: "conv:c1" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mockStop).toHaveBeenCalledWith("conv:c1");
  });

  it("rejects scopes that do not belong to the user", async () => {
    mockConversationFindFirst.mockResolvedValueOnce(null);
    const res = await stopPost(request({ sessionKey: "conv:foreign" }));
    expect(res.status).toBe(400);
    expect(mockStop).not.toHaveBeenCalled();
  });

  it("accepts an existing subagent scope and rejects unknown ones", async () => {
    mockGetSubagent.mockReturnValueOnce({ id: "sa1" });
    const okRes = await stopPost(request({ sessionKey: "sa:sa1" }));
    expect(okRes.status).toBe(200);
    expect(mockStop).toHaveBeenCalledWith("sa:sa1");

    mockGetSubagent.mockReturnValueOnce(null);
    const badRes = await stopPost(request({ sessionKey: "sa:missing" }));
    expect(badRes.status).toBe(400);
    expect(mockStop).toHaveBeenCalledTimes(1);
  });

  it("rejects a missing scope", async () => {
    const res = await stopPost(request({}));
    expect(res.status).toBe(400);
    expect(mockStop).not.toHaveBeenCalled();
  });
});
