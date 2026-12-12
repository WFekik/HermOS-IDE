import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/session", () => ({
  requireUser: vi.fn().mockResolvedValue({ id: "u1", role: "user" }),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn().mockResolvedValue(null),
}));

const mockCancel = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ai/subagent-executor", () => ({
  cancelSubagent: mockCancel,
}));

vi.mock("@/lib/db", () => ({
  db: { auditLog: { create: vi.fn().mockResolvedValue({}) } },
}));

import { POST } from "./route";

const ctx = { params: Promise.resolve({ id: "sa1" }) };

function request(): NextRequest {
  return new NextRequest("http://127.0.0.1:3000/api/agents/subagents/sa1/stop", {
    method: "POST",
  });
}

describe("POST /api/agents/subagents/[id]/stop", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("cancels a running subagent", async () => {
    mockCancel.mockReturnValueOnce({ ok: true });
    const res = await POST(request(), ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mockCancel).toHaveBeenCalledWith("u1", "sa1");
  });

  it("maps unknown subagents to 404 and finished ones to 409", async () => {
    mockCancel.mockReturnValueOnce({
      ok: false,
      reason: "not_found",
      error: "Subagent not found.",
    });
    expect((await POST(request(), ctx)).status).toBe(404);

    mockCancel.mockReturnValueOnce({
      ok: false,
      reason: "terminal",
      error: "Subagent already finished.",
    });
    expect((await POST(request(), ctx)).status).toBe(409);
  });
});
