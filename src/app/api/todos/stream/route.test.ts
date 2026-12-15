import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { requireUserMock, findUniqueMock, loadTodosMock } = vi.hoisted(() => ({
  requireUserMock: vi.fn(),
  findUniqueMock: vi.fn(),
  loadTodosMock: vi.fn(),
}));

vi.mock("@/lib/session", () => ({ requireUser: requireUserMock }));
vi.mock("@/lib/db", () => ({
  db: { conversation: { findUnique: findUniqueMock } },
}));
vi.mock("@/lib/todo-pubsub", () => ({
  loadAgentTodosForConversation: loadTodosMock,
  subscribeTodoUpdates: () => () => {},
}));

import { GET } from "./route";

const STREAM_URL = "http://127.0.0.1:3000/api/todos/stream?conversationId=conv-1";

describe("GET /api/todos/stream", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireUserMock.mockResolvedValue({ id: "user-1" });
    findUniqueMock.mockResolvedValue({ id: "conv-1", userId: "user-1" });
    loadTodosMock.mockResolvedValue([]);
  });

  it("caps concurrent todo streams per user and frees slots on cancel", async () => {
    const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await GET(new NextRequest(STREAM_URL));
      expect(res.status).toBe(200);
      readers.push(res.body!.getReader());
    }

    const capped = await GET(new NextRequest(STREAM_URL));
    expect(capped.status).toBe(429);
    expect(capped.headers.get("Retry-After")).toBe("5");

    for (const reader of readers) await reader.cancel();

    const after = await GET(new NextRequest(STREAM_URL));
    expect(after.status).toBe(200);
    await after.body!.cancel();
  });
});
