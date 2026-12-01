import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { findUniqueMock, loadToolsMock, execToolMock } = vi.hoisted(() => ({
  findUniqueMock: vi.fn(),
  loadToolsMock: vi.fn(),
  execToolMock: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  requireUser: vi.fn().mockResolvedValue({ id: "u1", role: "user" }),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn().mockResolvedValue(null),
  getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
}));

vi.mock("@/lib/workspace", () => ({
  getActiveWorkspace: vi.fn().mockResolvedValue({ rootDir: "C:/ws" }),
}));

vi.mock("@/lib/plugins/plugin-runtime", () => ({
  loadPluginTools: loadToolsMock,
  executePluginTool: execToolMock,
}));

vi.mock("@/lib/db", () => ({
  db: {
    user: {
      findUnique: vi.fn().mockResolvedValue({ id: "sys-1" }),
    },
    plugin: {
      findUnique: findUniqueMock,
    },
  },
}));

import { POST } from "./route";

describe("POST /api/plugins/[id]/test", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 404 when plugin does not exist or belongs to another user", async () => {
    findUniqueMock.mockResolvedValueOnce(null);
    const res = await POST(
      new NextRequest("http://127.0.0.1:3000/api/plugins/missing/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: "missing" }) },
    );
    expect(res.status).toBe(404);
  });

  it("executes matching active tool and returns output", async () => {
    findUniqueMock.mockResolvedValueOnce({
      id: "plug-1",
      userId: "u1",
      name: "slack-webhook",
    });
    loadToolsMock.mockResolvedValueOnce([
      {
        name: "slack_send_message",
        pluginId: "plug-1",
        pluginName: "slack-webhook",
        handler: "api",
      },
    ]);
    execToolMock.mockResolvedValueOnce({ ok: true, delivered: true });

    const res = await POST(
      new NextRequest("http://127.0.0.1:3000/api/plugins/plug-1/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toolName: "slack_send_message", args: { text: "hi" } }),
      }),
      { params: Promise.resolve({ id: "plug-1" }) },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      tool: "slack_send_message",
      result: { ok: true, delivered: true },
    });
  });
});
