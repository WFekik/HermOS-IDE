import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/ai/command-delivery", () => ({
  initCommandDelivery: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  requireUser: vi.fn().mockResolvedValue({ id: "user-1", email: "test@hermos.local" }),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn().mockResolvedValue(null),
  RATE_LIMITS: { chat: { capacity: 60, refillPerSec: 1 } },
}));

vi.mock("@/lib/ai/subagent-delivery", () => ({
  consumeWakeGrant: vi.fn().mockReturnValue(false),
}));

vi.mock("@/lib/permissions-prompt", () => ({
  cancelPendingForConversation: vi.fn(),
}));

vi.mock("@/lib/question-prompt", () => ({
  cancelPendingQuestionsForConversation: vi.fn(),
}));

vi.mock("@/lib/ai/executor", () => ({
  executeChat: vi.fn(),
}));

import { executeChat } from "@/lib/ai/executor";
import { db } from "@/lib/db";
import { POST as chatPost } from "./route";
import { POST as regeneratePost } from "@/app/api/conversations/[id]/regenerate/route";

async function drainSseEvents(res: Response): Promise<Array<Record<string, unknown>>> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const events: Array<Record<string, unknown>> = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    for (const chunk of buf.split("\n\n")) {
      const line = chunk.trim();
      if (line.startsWith("data: ")) {
        try {
          events.push(JSON.parse(line.slice(6)));
        } catch {
          /* ignore */
        }
      }
    }
    const lastSep = buf.lastIndexOf("\n\n");
    if (lastSep !== -1) buf = buf.slice(lastSep + 2);
  }
  return events;
}

describe("SSE inactivity timeout counts stream_heartbeat as activity", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps /api/agents/chat alive when only stream_heartbeat events fire for well over 5 minutes (silent tool work)", async () => {
    vi.mocked(executeChat).mockImplementation(async ({ emit }) => {
      // Heartbeats only (a long silent tool run) far past the old 5-minute
      // kill window, then the run completes normally. executeChat must stay
      // pending until done — resolving early would close the SSE stream.
      await new Promise<void>((resolve) => {
        const hb = setInterval(() => {
          emit({ type: "stream_heartbeat", ts: Date.now() });
        }, 5_000);
        setTimeout(() => {
          clearInterval(hb);
          emit({ type: "done", messageId: "msg-hb-1", final: true });
          resolve();
        }, 600_000);
      });
    });

    const req = new NextRequest("http://127.0.0.1:3000/api/agents/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", host: "127.0.0.1:3000" },
      body: JSON.stringify({
        conversationId: "conv-hb-1",
        message: "hello",
        provider: "openai",
        model: "gpt-4o",
      }),
    });

    const res = await chatPost(req);
    const eventsPromise = drainSseEvents(res);

    await vi.advanceTimersByTimeAsync(1_200_000);
    const events = await eventsPromise;

    expect(events.some((e) => e.type === "done" && e.final === true)).toBe(true);
    expect(events.some((e) => e.code === "PROVIDER_TIMEOUT")).toBe(false);
  });

  it("aborts /api/agents/chat with PROVIDER_TIMEOUT when the provider is truly silent (no events at all)", async () => {
    vi.mocked(executeChat).mockImplementation(async ({ signal }) => {
      await new Promise<void>((_, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    });

    const req = new NextRequest("http://127.0.0.1:3000/api/agents/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", host: "127.0.0.1:3000" },
      body: JSON.stringify({
        conversationId: "conv-hb-silent",
        message: "hello",
        provider: "openai",
        model: "gpt-4o",
      }),
    });

    const res = await chatPost(req);
    const eventsPromise = drainSseEvents(res);

    await vi.advanceTimersByTimeAsync(305_000);
    const events = await eventsPromise;

    expect(events.some((e) => e.type === "error" && e.code === "PROVIDER_TIMEOUT")).toBe(true);
  });

  it("keeps /api/agents/chat alive when delta events arrive before 5 minutes", async () => {
    vi.mocked(executeChat).mockImplementation(async ({ emit, signal }) => {
      await new Promise<void>((resolve, reject) => {
        const t1 = setTimeout(() => emit({ type: "delta", content: "working" }), 200_000);
        const t2 = setTimeout(() => {
          emit({ type: "done", messageId: "msg-1", final: true });
          resolve();
        }, 400_000);
        signal?.addEventListener("abort", () => {
          clearTimeout(t1);
          clearTimeout(t2);
          reject(new Error("aborted"));
        });
      });
    });

    const req = new NextRequest("http://127.0.0.1:3000/api/agents/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", host: "127.0.0.1:3000" },
      body: JSON.stringify({
        conversationId: "conv-hb-2",
        message: "hello",
        provider: "openai",
        model: "gpt-4o",
      }),
    });

    const res = await chatPost(req);
    const eventsPromise = drainSseEvents(res);

    await vi.advanceTimersByTimeAsync(410_000);
    const events = await eventsPromise;

    expect(events.some((e) => e.type === "done" && e.final === true)).toBe(true);
    expect(events.some((e) => e.code === "PROVIDER_TIMEOUT")).toBe(false);
  });

  it("keeps /api/conversations/[id]/regenerate alive when only stream_heartbeat events fire (silent tool work)", async () => {
    vi.spyOn(db.conversation, "findUnique").mockResolvedValue({
      id: "conv-regen-1",
      userId: "user-1",
      provider: "openai",
      model: "gpt-4o",
      mode: "agent",
      systemPrompt: null,
    } as any);
    vi.spyOn(db.message, "findUnique").mockResolvedValue({
      id: "msg-asst-1",
      conversationId: "conv-regen-1",
      role: "assistant",
      createdAt: new Date(2000),
    } as any);
    vi.spyOn(db.message, "findFirst").mockResolvedValue({
      id: "msg-user-1",
      conversationId: "conv-regen-1",
      role: "user",
      content: "retry please",
      createdAt: new Date(1000),
    } as any);
    vi.spyOn(db, "$transaction").mockResolvedValue([] as any);

    vi.mocked(executeChat).mockImplementation(async ({ emit }) => {
      // Same contract as the chat test: stay pending until done so the SSE
      // stream remains open across the heartbeat-only window.
      await new Promise<void>((resolve) => {
        const hb = setInterval(() => {
          emit({ type: "stream_heartbeat", ts: Date.now() });
        }, 5_000);
        setTimeout(() => {
          clearInterval(hb);
          emit({ type: "done", messageId: "msg-hb-regen", final: true });
          resolve();
        }, 600_000);
      });
    });

    const req = new NextRequest("http://127.0.0.1:3000/api/conversations/conv-regen-1/regenerate", {
      method: "POST",
      headers: { "Content-Type": "application/json", host: "127.0.0.1:3000" },
      body: JSON.stringify({ messageId: "msg-asst-1" }),
    });

    const res = await regeneratePost(req, { params: Promise.resolve({ id: "conv-regen-1" }) });
    const eventsPromise = drainSseEvents(res);

    await vi.advanceTimersByTimeAsync(1_200_000);
    const events = await eventsPromise;

    expect(events.some((e) => e.type === "done" && e.final === true)).toBe(true);
    expect(events.some((e) => e.code === "PROVIDER_TIMEOUT")).toBe(false);
  });

  it("imposes no inactivity deadline on local providers during long prompt prefill", async () => {
    vi.mocked(executeChat).mockImplementation(async ({ emit, signal }) => {
      const hb = setInterval(() => {
        emit({ type: "stream_heartbeat", ts: Date.now() });
      }, 5_000);

      // A one-hour prefill must not be killed: local runs have no route deadline.
      await new Promise<void>((resolve, reject) => {
        const finishTimer = setTimeout(() => {
          clearInterval(hb);
          emit({ type: "delta", content: "local-ok" });
          emit({ type: "done", messageId: "msg-1", final: true });
          resolve();
        }, 3_600_000);

        signal?.addEventListener("abort", () => {
          clearInterval(hb);
          clearTimeout(finishTimer);
          reject(new Error("aborted"));
        });
      });
    });

    const req = new NextRequest("http://127.0.0.1:3000/api/agents/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", host: "127.0.0.1:3000" },
      body: JSON.stringify({
        conversationId: "conv-local-1",
        message: "analyze large context",
        provider: "ollama",
        model: "qwen2.5-coder:32b",
      }),
    });

    const res = await chatPost(req);
    const eventsPromise = drainSseEvents(res);

    await vi.advanceTimersByTimeAsync(3_650_000);
    const events = await eventsPromise;

    expect(events.some((e) => e.type === "delta" && e.content === "local-ok")).toBe(true);
    expect(events.some((e) => e.type === "done" && e.final === true)).toBe(true);
    expect(events.some((e) => e.code === "PROVIDER_TIMEOUT")).toBe(false);
  });
});
