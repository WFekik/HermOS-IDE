import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { POST, PATCH, DELETE } from "./route";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/session";
import { isAgentRunning } from "@/lib/agent-abort";
import {
  clearQueuedUserTurns,
  enqueueUserTurn,
  hasQueuedUserTurn,
  takeQueuedUserTurns,
} from "@/lib/ai/user-queue";

vi.mock("@/lib/session", () => ({
  requireUser: vi.fn(),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn().mockResolvedValue(null),
  RATE_LIMITS: { chat: { capacity: 30, refillPerSec: 1 } },
}));

vi.mock("@/lib/mentions", () => ({
  parseMentions: vi.fn(() => []),
}));

vi.mock("@/lib/ai/executor", () => ({
  buildMentionContext: vi.fn().mockResolvedValue({ contextBlock: "" }),
  extractAttachmentPreview: vi.fn(() => ""),
  resolveAttachments: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/lib/agent-abort", () => ({
  isAgentRunning: vi.fn(() => false),
}));

vi.mock("@/lib/db", () => ({
  db: {
    $queryRaw: vi.fn(),
    conversation: { findUnique: vi.fn() },
    message: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
  },
}));

const mockDb = vi.mocked(db);
const mockRequireUser = vi.mocked(requireUser);
const mockIsRunActive = vi.mocked(isAgentRunning);

describe("/api/agents/chat/queue", () => {
  const userId = "user-q-1";
  const convId = "conv-q-1";
  const msgId = "11111111-1111-4111-8111-111111111111";

  beforeEach(() => {
    vi.clearAllMocks();
    clearQueuedUserTurns(userId, convId);
    mockRequireUser.mockResolvedValue({ id: userId } as never);
    mockIsRunActive.mockReturnValue(false);
    (mockDb.conversation.findUnique as any).mockResolvedValue({ userId } as never);
    (mockDb.$queryRaw as any).mockResolvedValue([]);
  });

  it("POST queues a new user turn and records it in user-queue", async () => {
    (mockDb.message.create as any).mockResolvedValueOnce({ id: msgId } as never);
    const req = new NextRequest("http://localhost/api/agents/chat/queue", {
      method: "POST",
      body: JSON.stringify({ conversationId: convId, message: "Next step", messageId: msgId }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(hasQueuedUserTurn(userId, convId, msgId)).toBe(true);
  });

  it("POST rolls the row back with 429 when the queue is full (no silent drop)", async () => {
    for (let i = 0; i < 20; i++) {
      enqueueUserTurn(userId, convId, `filler-${i}`);
    }
    (mockDb.message.create as any).mockResolvedValueOnce({ id: msgId } as never);
    (mockDb.message.delete as any).mockResolvedValue({});
    const req = new NextRequest("http://localhost/api/agents/chat/queue", {
      method: "POST",
      body: JSON.stringify({ conversationId: convId, message: "One too many", messageId: msgId }),
    });
    const res = await POST(req);
    expect(res.status).toBe(429);
    expect(hasQueuedUserTurn(userId, convId, msgId)).toBe(false);
    expect(mockDb.message.delete).toHaveBeenCalledWith({ where: { id: msgId } });
  });

  it("PATCH does not false-409 on an assistant row created the same millisecond before the queued turn", async () => {
    enqueueUserTurn(userId, convId, msgId);
    mockIsRunActive.mockReturnValue(true);
    (mockDb.message.findUnique as any).mockResolvedValue({
      id: msgId,
      conversationId: convId,
      role: "user",
      attachments: null,
      createdAt: new Date(1000),
    });
    // rowid ordering (mocked here as no later assistant row) keeps an earlier
    // same-millisecond assistant message from looking like a response.
    (mockDb.$queryRaw as any).mockResolvedValue([]);
    (mockDb.message.update as any).mockResolvedValue({});

    const req = new NextRequest("http://localhost/api/agents/chat/queue", {
      method: "PATCH",
      body: JSON.stringify({ conversationId: convId, messageId: msgId, message: "Edited queued" }),
    });
    const res = await PATCH(req);
    expect(res.status).toBe(200);
  });

  it("PATCH returns 409 when an assistant row was inserted after the queued turn in the same millisecond", async () => {
    enqueueUserTurn(userId, convId, msgId);
    mockIsRunActive.mockReturnValue(true);
    (mockDb.message.findUnique as any).mockResolvedValue({
      id: msgId,
      conversationId: convId,
      role: "user",
      attachments: null,
      createdAt: new Date(1000),
    });
    (mockDb.$queryRaw as any).mockResolvedValue([{ id: "assistant-later" }]);

    const req = new NextRequest("http://localhost/api/agents/chat/queue", {
      method: "PATCH",
      body: JSON.stringify({ conversationId: convId, messageId: msgId, message: "Too late" }),
    });
    const res = await PATCH(req);
    expect(res.status).toBe(409);
    expect(mockDb.message.update).not.toHaveBeenCalled();
  });

  it("POST still returns 429 and logs if the overflow rollback delete fails", async () => {
    for (let i = 0; i < 20; i++) {
      enqueueUserTurn(userId, convId, `filler-${i}`);
    }
    (mockDb.message.create as any).mockResolvedValueOnce({ id: msgId } as never);
    (mockDb.message.delete as any).mockRejectedValueOnce(new Error("db locked"));
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const req = new NextRequest("http://localhost/api/agents/chat/queue", {
        method: "POST",
        body: JSON.stringify({ conversationId: convId, message: "One too many", messageId: msgId }),
      });
      const res = await POST(req);
      expect(res.status).toBe(429);
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining(`rollback delete failed for ${msgId}`),
        expect.any(Error),
      );
    } finally {
      logSpy.mockRestore();
    }
  });

  it("PATCH edits a still-queued turn and returns 409 if the running executor already drained it", async () => {
    enqueueUserTurn(userId, convId, msgId);
    mockIsRunActive.mockReturnValue(true);
    (mockDb.message.findUnique as any).mockResolvedValue({
      id: msgId,
      conversationId: convId,
      role: "user",
      attachments: null,
      createdAt: new Date(1000),
    });
    (mockDb.$queryRaw as any).mockResolvedValue([]);
    (mockDb.message.update as any).mockResolvedValue({});

    const okReq = new NextRequest("http://localhost/api/agents/chat/queue", {
      method: "PATCH",
      body: JSON.stringify({ conversationId: convId, messageId: msgId, message: "Edited queued" }),
    });
    const okRes = await PATCH(okReq);
    expect(okRes.status).toBe(200);

    // Simulate executor draining the queue mid-run
    takeQueuedUserTurns(userId, convId);
    const conflictReq = new NextRequest("http://localhost/api/agents/chat/queue", {
      method: "PATCH",
      body: JSON.stringify({ conversationId: convId, messageId: msgId, message: "Too late" }),
    });
    const conflictRes = await PATCH(conflictReq);
    expect(conflictRes.status).toBe(409);
  });

  it("DELETE cancels a still-queued turn and returns 409 if already picked up by running agent", async () => {
    enqueueUserTurn(userId, convId, msgId);
    mockIsRunActive.mockReturnValue(true);
    (mockDb.message.findUnique as any).mockResolvedValue({
      id: msgId,
      conversationId: convId,
      role: "user",
      createdAt: new Date(1000),
    });
    (mockDb.$queryRaw as any).mockResolvedValue([]);
    (mockDb.message.delete as any).mockResolvedValue({});

    const okReq = new NextRequest("http://localhost/api/agents/chat/queue", {
      method: "DELETE",
      body: JSON.stringify({ conversationId: convId, messageId: msgId }),
    });
    const okRes = await DELETE(okReq);
    expect(okRes.status).toBe(200);
    expect(hasQueuedUserTurn(userId, convId, msgId)).toBe(false);
    expect(mockDb.message.delete).toHaveBeenCalledWith({ where: { id: msgId } });

    // If not in queue and agent is running -> 409
    const conflictReq = new NextRequest("http://localhost/api/agents/chat/queue", {
      method: "DELETE",
      body: JSON.stringify({ conversationId: convId, messageId: msgId }),
    });
    const conflictRes = await DELETE(conflictReq);
    expect(conflictRes.status).toBe(409);
  });
});
