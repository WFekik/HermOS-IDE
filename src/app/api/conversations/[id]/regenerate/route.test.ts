import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { NextRequest } from "next/server";

const executeChat = vi.fn();
const dbMock = {
  conversation: {
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  message: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    deleteMany: vi.fn(),
  },
  toolExecution: {
    deleteMany: vi.fn(),
  },
  $transaction: vi.fn(),
};

vi.mock("@/lib/session", () => ({
  requireUser: vi.fn(async () => ({ id: "user-1", email: "test@hermos.io" })),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn(async () => null),
  getClientIp: vi.fn(() => "127.0.0.1"),
}));

vi.mock("@/lib/db", () => ({
  db: dbMock,
}));

vi.mock("@/lib/ai/executor", () => ({
  executeChat: (...args: unknown[]) => executeChat(...args),
}));

vi.mock("@/lib/agent-abort", () => ({
  registerAgentAbort: vi.fn(),
  unregisterAgentAbort: vi.fn(),
}));

vi.mock("@/lib/permissions-prompt", () => ({
  cancelPendingForConversation: vi.fn(),
}));

vi.mock("@/lib/question-prompt", () => ({
  cancelPendingQuestionsForConversation: vi.fn(),
}));

const { POST } = await import("./route");

function request(body: unknown): NextRequest {
  return new NextRequest("http://127.0.0.1/api/conversations/conv-1/regenerate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/conversations/[id]/regenerate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.HOSTNAME = "127.0.0.1";
    dbMock.conversation.findUnique.mockResolvedValue({
      id: "conv-1",
      userId: "user-1",
      provider: "openai",
      model: "gpt-4o",
      mode: "agent",
      systemPrompt: null,
    });
    dbMock.message.findUnique.mockResolvedValue({
      id: "msg-assistant",
      conversationId: "conv-1",
      role: "assistant",
      createdAt: new Date("2026-01-01T00:00:02Z"),
    });
    dbMock.message.findFirst.mockResolvedValue({
      id: "msg-user",
      conversationId: "conv-1",
      role: "user",
      content: "redo this",
      createdAt: new Date("2026-01-01T00:00:01Z"),
    });
    dbMock.message.deleteMany.mockResolvedValue({ count: 1 });
    dbMock.toolExecution.deleteMany.mockResolvedValue({ count: 0 });
    dbMock.conversation.update.mockResolvedValue({});
    dbMock.$transaction.mockResolvedValue([]);
    executeChat.mockResolvedValue(undefined);
  });

  afterAll(() => {
    delete process.env.HOSTNAME;
  });

  it("forwards the client's context governance settings to the executor", async () => {
    const contextConfig = {
      pruneProtectPercent: 20,
      compactionBufferPercent: 5,
      outputTokenCapPercent: 10,
      tailTurns: 2,
    };

    const res = await POST(request({ messageId: "msg-assistant", contextConfig }), {
      params: Promise.resolve({ id: "conv-1" }),
    });
    await res.text();

    expect(res.status).toBe(200);
    expect(executeChat).toHaveBeenCalledTimes(1);
    expect(executeChat.mock.calls[0][0].req.contextConfig).toEqual(contextConfig);
  });

  it("omits context governance when the client does not send any", async () => {
    const res = await POST(request({ messageId: "msg-assistant" }), {
      params: Promise.resolve({ id: "conv-1" }),
    });
    await res.text();

    expect(res.status).toBe(200);
    expect(executeChat.mock.calls[0][0].req.contextConfig).toBeUndefined();
  });

  it("rejects out-of-range context governance instead of silently clamping it", async () => {
    const res = await POST(
      request({ messageId: "msg-assistant", contextConfig: { compactionBufferPercent: 99 } }),
      { params: Promise.resolve({ id: "conv-1" }) },
    );

    expect(res.status).toBe(400);
    expect(executeChat).not.toHaveBeenCalled();
  });
});
