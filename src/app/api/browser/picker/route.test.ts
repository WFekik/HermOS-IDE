import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/session", () => ({
  requireUser: vi.fn(async () => ({ id: "user-1", role: "user" })),
}));
vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/browser", () => ({
  browserStartPicker: vi.fn(async () => ({ ok: true, active: true })),
  browserPollPicker: vi.fn(async () => ({
    ok: true,
    active: true,
    hasSelection: false,
    cancelled: false,
    submitted: null,
  })),
  browserStopPicker: vi.fn(async () => ({ ok: true })),
  isBrowserSessionControlledByAgent: vi.fn(() => false),
  resolveScopedBrowserKey: vi.fn((userId: string, scope?: string | null) =>
    scope ? `${userId}:${scope}` : userId,
  ),
}));

import { POST } from "./route";
import {
  browserPollPicker,
  browserStartPicker,
  browserStopPicker,
  isBrowserSessionControlledByAgent,
} from "@/lib/browser";

describe("POST /api/browser/picker", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects invalid payloads", async () => {
    const req = new NextRequest("http://localhost/api/browser/picker", {
      method: "POST",
      body: JSON.stringify({ action: "invalid" }),
    });
    expect((await POST(req)).status).toBe(400);
  });

  it("blocks start when agent controls the browser tab", async () => {
    vi.mocked(isBrowserSessionControlledByAgent).mockReturnValueOnce(true);
    const req = new NextRequest("http://localhost/api/browser/picker", {
      method: "POST",
      body: JSON.stringify({ action: "start", sessionKey: "conv:1" }),
    });
    expect((await POST(req)).status).toBe(409);
    expect(browserStartPicker).not.toHaveBeenCalled();
  });

  it("dispatches start, poll, and stop actions with scoped sessionKey", async () => {
    const startRes = await POST(
      new NextRequest("http://localhost/api/browser/picker", {
        method: "POST",
        body: JSON.stringify({ action: "start", sessionKey: "conv:1" }),
      }),
    );
    expect(startRes.status).toBe(200);
    expect(browserStartPicker).toHaveBeenCalledWith("user-1:conv:1");

    const pollRes = await POST(
      new NextRequest("http://localhost/api/browser/picker", {
        method: "POST",
        body: JSON.stringify({ action: "poll", sessionKey: "conv:1" }),
      }),
    );
    expect(pollRes.status).toBe(200);
    expect(browserPollPicker).toHaveBeenCalledWith("user-1:conv:1");

    const stopRes = await POST(
      new NextRequest("http://localhost/api/browser/picker", {
        method: "POST",
        body: JSON.stringify({ action: "stop", sessionKey: "conv:1" }),
      }),
    );
    expect(stopRes.status).toBe(200);
    expect(browserStopPicker).toHaveBeenCalledWith("user-1:conv:1");
  });
});
