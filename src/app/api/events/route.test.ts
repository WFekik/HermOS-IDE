import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const {
  requireUserMock,
  findManyConvMock,
  loadTodosMock,
  getPendingPermsMock,
  getSubagentsMock,
} = vi.hoisted(() => ({
  requireUserMock: vi.fn(),
  findManyConvMock: vi.fn(),
  loadTodosMock: vi.fn(),
  getPendingPermsMock: vi.fn(),
  getSubagentsMock: vi.fn(),
}));

vi.mock("@/lib/ai/command-delivery", () => ({ initCommandDelivery: vi.fn() }));
vi.mock("@/lib/session", () => ({ requireUser: requireUserMock }));
vi.mock("@/lib/db", () => ({
  db: { conversation: { findMany: findManyConvMock } },
}));
vi.mock("@/lib/todo-pubsub", () => ({
  loadAgentTodosForConversation: loadTodosMock,
  subscribeTodoUpdates: () => () => {},
}));
vi.mock("@/lib/ai/subagent-session", () => ({
  subscribeUserSubagentPermissions: () => () => {},
  getPendingPermissionSessions: getPendingPermsMock,
  subscribeSubagentUpdates: () => () => {},
  subscribeSubagentPartials: () => () => {},
  subscribeSubagentWake: () => () => {},
  getSession: () => undefined,
}));
vi.mock("@/lib/ai/subagents", () => ({ getSubagents: getSubagentsMock }));
vi.mock("@/lib/ai/subagent-delivery", () => ({ hasPendingWakeGrant: () => false }));
vi.mock("@/lib/workspace", () => ({
  getActiveWorkspace: vi.fn().mockResolvedValue({ rootDir: "C:\\ws" }),
  ensureDefaultWorkspace: vi.fn(),
}));
vi.mock("@/lib/file-watcher", () => ({
  addGlobalWatchHook: vi.fn(),
  subscribeToFileWatch: () => () => {},
}));
vi.mock("@/lib/lsp/client-manager", () => ({ notifyLspFileChanged: vi.fn() }));

import { GET } from "./route";

describe("GET /api/events", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireUserMock.mockResolvedValue({ id: "user-1" });
    findManyConvMock.mockResolvedValue([{ id: "conv-1" }]);
    loadTodosMock.mockResolvedValue([{ id: "t-1", content: "Build", status: "pending", priority: "low" }]);
    getPendingPermsMock.mockReturnValue([]);
    getSubagentsMock.mockReturnValue([]);
  });

  it("rejects non-loopback hosts", async () => {
    const req = new NextRequest("http://evil.example.com/api/events", {
      headers: { host: "evil.example.com" },
    });
    const res = await GET(req);
    expect(res.status).toBe(403);
  });

  it("rejects unauthenticated requests", async () => {
    requireUserMock.mockRejectedValueOnce(new Error("unauth"));
    const req = new NextRequest("http://127.0.0.1:3000/api/events", {
      headers: { host: "127.0.0.1:3000" },
    });
    const res = await GET(req);
    expect(res.status).toBe(401);
  });

  it("streams initial snapshots for requested channels scoped by user ownership", async () => {
    const ac = new AbortController();
    const req = new NextRequest(
      "http://127.0.0.1:3000/api/events?channels=watch,subagents,todos&conversationIds=conv-1,foreign-conv",
      {
        headers: { host: "127.0.0.1:3000" },
        signal: ac.signal,
      },
    );
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let collected = "";
    for (let i = 0; i < 4; i++) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
      if (collected.includes("todos_snapshot") && collected.includes("subagents_snapshot")) break;
    }

    expect(collected).toContain("event: watch");
    expect(collected).toContain("event: subagents_snapshot");
    expect(collected).toContain("event: todos_snapshot");
    expect(collected).not.toContain("foreign-conv");

    ac.abort();
    await reader.cancel();
  });

  it("caps concurrent event streams per user and frees slots on disconnect", async () => {
    const controllers: AbortController[] = [];
    const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];

    for (let i = 0; i < 4; i++) {
      const ac = new AbortController();
      controllers.push(ac);
      const req = new NextRequest("http://127.0.0.1:3000/api/events", {
        headers: { host: "127.0.0.1:3000" },
        signal: ac.signal,
      });
      const res = await GET(req);
      expect(res.status).toBe(200);
      readers.push(res.body!.getReader());
    }

    const capped = await GET(
      new NextRequest("http://127.0.0.1:3000/api/events", {
        headers: { host: "127.0.0.1:3000" },
      }),
    );
    expect(capped.status).toBe(429);
    expect(capped.headers.get("Retry-After")).toBe("5");

    for (const ac of controllers) ac.abort();
    for (const reader of readers) await reader.cancel();

    const after = await GET(
      new NextRequest("http://127.0.0.1:3000/api/events", {
        headers: { host: "127.0.0.1:3000" },
      }),
    );
    expect(after.status).toBe(200);
    await after.body!.cancel();
  });
});
