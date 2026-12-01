import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  getActiveWorkspace: vi.fn(),
  subscribeToFileWatch: vi.fn(),
  addGlobalWatchHook: vi.fn(),
  notifyLspFileChanged: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  requireUser: () => mocks.requireUser(),
}));

vi.mock("@/lib/workspace", () => ({
  getActiveWorkspace: (...args: unknown[]) => mocks.getActiveWorkspace(...args),
  ensureDefaultWorkspace: (...args: unknown[]) => mocks.getActiveWorkspace(...args),
}));

vi.mock("@/lib/file-watcher", () => ({
  addGlobalWatchHook: (...args: unknown[]) => mocks.addGlobalWatchHook(...args),
  subscribeToFileWatch: (...args: unknown[]) => mocks.subscribeToFileWatch(...args),
}));

vi.mock("@/lib/lsp/client-manager", () => ({
  notifyLspFileChanged: (...args: unknown[]) => mocks.notifyLspFileChanged(...args),
}));

import { GET } from "./route";

describe("GET /api/workspace/watch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const g = globalThis as unknown as { __hermosWatchConns?: Map<string, unknown[]> };
    g.__hermosWatchConns?.clear();
    mocks.requireUser.mockResolvedValue({ id: "watch-u1", email: "w@hermos.local" });
    mocks.getActiveWorkspace.mockResolvedValue({ id: "ws-1", name: "ws", rootDir: "/ws/demo" });
  });

  it("rejects non-loopback hosts and unauthenticated callers", async () => {
    const badHostReq = new NextRequest("http://evil.example.com/api/workspace/watch", {
      headers: { host: "evil.example.com" },
    });
    expect((await GET(badHostReq)).status).toBe(403);

    mocks.requireUser.mockRejectedValueOnce(new Error("Unauthorized"));
    const unauthReq = new NextRequest("http://127.0.0.1:3000/api/workspace/watch");
    expect((await GET(unauthReq)).status).toBe(401);
  });

  it("streams ready + file watch events and cleans up on abort", async () => {
    const unsub = vi.fn();
    let emitEvent: ((ev: { path: string; event: string; timestamp: number }) => void) | null = null;
    mocks.subscribeToFileWatch.mockImplementation((_uid, _root, cb) => {
      emitEvent = cb;
      return unsub;
    });

    const ac = new AbortController();
    const req = new NextRequest("http://127.0.0.1:3000/api/workspace/watch?clientId=tab1", {
      signal: ac.signal,
    });
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    expect(decoder.decode(first.value)).toContain('"event":"ready"');

    emitEvent!({ path: "src/app.ts", event: "change", timestamp: 1234 });
    const second = await reader.read();
    expect(decoder.decode(second.value)).toContain('"path":"src/app.ts"');

    ac.abort();
    expect(unsub).toHaveBeenCalledTimes(1);
    const g = globalThis as unknown as { __hermosWatchConns?: Map<string, unknown[]> };
    expect(g.__hermosWatchConns?.size ?? 0).toBe(0);
  });

  it("caps active connections per user at 4 and evicts oldest", async () => {
    const unsubs: Array<ReturnType<typeof vi.fn>> = [];
    mocks.subscribeToFileWatch.mockImplementation(() => {
      const fn = vi.fn();
      unsubs.push(fn);
      return fn;
    });

    for (let i = 0; i < 5; i++) {
      const res = await GET(
        new NextRequest(`http://127.0.0.1:3000/api/workspace/watch?clientId=tab-${i}`),
      );
      expect(res.status).toBe(200);
    }

    // Oldest connection (tab-0) was cleaned up when 5th connected
    expect(unsubs[0]).toHaveBeenCalledTimes(1);
    const g = globalThis as unknown as { __hermosWatchConns?: Map<string, Array<{ cleanup: () => void }>> };
    const list = g.__hermosWatchConns?.get("watch-u1") ?? [];
    expect(list).toHaveLength(4);
    for (const c of [...list]) c.cleanup();
  });
});
