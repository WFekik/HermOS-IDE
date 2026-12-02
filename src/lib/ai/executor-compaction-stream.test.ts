import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatStreamEvent } from "@/lib/types";

const mocks = vi.hoisted(() => ({
  probeLocalModelContextWindow: vi.fn(),
  refreshProviderModels: vi.fn(),
  resolveOllamaContextWindows: vi.fn(),
}));

vi.mock("@/lib/ssrf", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ssrf")>();
  return {
    ...actual,
    assertUrlAllowed: vi.fn(async () => {}),
  };
});

vi.mock("@/lib/provider-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/provider-fetch")>();
  return {
    ...actual,
    refreshProviderModels: (...args: unknown[]) => mocks.refreshProviderModels(...args),
    resolveOllamaContextWindows: (...args: unknown[]) => mocks.resolveOllamaContextWindows(...args),
    probeLocalModelContextWindow: (...args: unknown[]) => mocks.probeLocalModelContextWindow(...args),
  };
});

vi.mock("./context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./context")>();
  return {
    ...actual,
    computeContextBudget: (opts: { contextWindow?: number; maxOutputTokens?: number }) => {
      if (!opts.contextWindow || opts.contextWindow <= 0) return undefined;
      const reservedOutput = Math.min(opts.maxOutputTokens ?? 4096, Math.floor(opts.contextWindow * 0.25));
      const compactionBuffer = Math.max(256, Math.floor(opts.contextWindow * 0.1));
      const usableInputBudget = Math.max(512, opts.contextWindow - reservedOutput - compactionBuffer);
      return {
        contextWindow: opts.contextWindow,
        reservedOutput,
        compactionBuffer,
        usableInputBudget,
        triggerThresholdTokens: Math.floor(usableInputBudget * 0.9),
        targetPostCompactTokens: Math.floor(usableInputBudget * 0.6),
        preserveRecentTokens: Math.floor(usableInputBudget * 0.35),
      };
    },
    shouldTriggerCompaction: (opts: { currentInputTokens: number; contextWindow?: number }) => {
      if (!opts.contextWindow || opts.contextWindow <= 0) {
        return { shouldCompact: false, reason: "none" as const };
      }
      const threshold = Math.floor(opts.contextWindow * 0.75);
      return {
        shouldCompact: opts.currentInputTokens >= threshold,
        reason: opts.currentInputTokens >= opts.contextWindow ? ("overflow" as const) : ("threshold" as const),
      };
    },
    runStreamingCompaction: async (opts: {
      compactionId?: string;
      via: "command" | "auto" | "overflow";
      messages: Array<{ role: string; content?: string | null }>;
      tokensBefore?: number;
      buildPrompt?: (transcript: string) => string;
      scrubPrompt?: (prompt: string) => string;
      callbacks?: {
        onStart?: (info: {
          compactionId: string;
          via: "command" | "auto" | "overflow";
          droppedCount: number;
          tokensBefore: number;
          phase: "pruning" | "summarizing";
        }) => void;
        onPhase?: (info: { compactionId: string; phase: "pruning" | "summarizing" }) => void;
        onDelta?: (info: { compactionId: string; content: string; phase: "pruning" | "summarizing" }) => void;
        onDone?: (info: {
          compactionId: string;
          via: "command" | "auto" | "overflow";
          dropped: number;
          tokensBefore: number;
          tokensAfter: number;
          summaryText: string;
          usedFallback: boolean;
        }) => void;
      };
      streamSummary: (prompt: string, onDelta: (chunk: string) => void) => Promise<string>;
    }) => {
      const compactionId = opts.compactionId ?? "cmp-test-1";
      const tokensBefore = opts.tokensBefore ?? 1000;
      opts.callbacks?.onStart?.({
        compactionId,
        via: opts.via,
        droppedCount: opts.messages.length,
        tokensBefore,
        phase: "summarizing",
      });
      const transcript = opts.messages.map((m) => `${m.role}: ${m.content ?? ""}`).join("\n");
      const rawPrompt = opts.buildPrompt ? opts.buildPrompt(transcript) : transcript;
      const prompt = opts.scrubPrompt ? opts.scrubPrompt(rawPrompt) : rawPrompt;
      const streamed = await opts.streamSummary(prompt, (chunk) => {
        opts.callbacks?.onDelta?.({
          compactionId,
          content: chunk,
          phase: "summarizing",
        });
      });
      const summaryText = streamed || "Heuristic summary fallback.";
      const tokensAfter = Math.max(10, Math.ceil(summaryText.length / 4));
      opts.callbacks?.onDone?.({
        compactionId,
        via: opts.via,
        dropped: opts.messages.length,
        tokensBefore,
        tokensAfter,
        summaryText,
        usedFallback: !streamed,
      });
      return {
        compactionId,
        summaryText,
        tokensBefore,
        tokensAfter,
        usedFallback: !streamed,
      };
    },
  };
});

describe("executeChat streaming compaction & non-blocking local runtime", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.probeLocalModelContextWindow.mockResolvedValue(undefined);
    mocks.resolveOllamaContextWindows.mockResolvedValue(new Map());
    mocks.refreshProviderModels.mockResolvedValue(undefined);
  });

  it("streams /compact live compaction_start -> compaction_delta -> compaction_done + context_trimmed without blocking", async () => {
    const { db } = await import("@/lib/db");
    const providerAuth = await import("@/lib/ai/provider-auth");
    const { executeChat } = await import("@/lib/ai/executor");

    const uid = `u-cmp-${Date.now()}`;
    const convId = `conv-cmp-${Date.now()}`;
    await db.user.create({
      data: { id: uid, email: `${uid}@example.com`, name: "CompactUser", role: "user" },
    });
    await db.conversation.create({
      data: { id: convId, userId: uid, title: "Compact Stream", mode: "chat", provider: "ollama", model: "qwen3:8b" },
    });
    // Seed 6 turns so /compact summarizes the middle
    const baseTs = Date.now() - 10_000;
    for (let i = 0; i < 6; i++) {
      await db.message.create({
        data: {
          conversationId: convId,
          role: i % 2 === 0 ? "user" : "assistant",
          content: `Turn ${i} substantive message details ${"word ".repeat(30)}`,
          createdAt: new Date(baseTs + i * 100),
        },
      });
    }

    vi.spyOn(providerAuth, "resolveProviderAuth").mockResolvedValue({
      provider: "ollama",
      apiKey: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      row: {
        id: "pk-cmp",
        userId: uid,
        provider: "ollama",
        encryptedKey: "",
        baseUrl: null,
        models: JSON.stringify([{ id: "qwen3:8b", enabled: true, serverContextWindow: 16384 }]),
        isActive: true,
      } as never,
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/chat")) {
        const lines = [
          JSON.stringify({ message: { role: "assistant", content: "Part 1 summary. " }, done: false }) + "\n",
          JSON.stringify({ message: { role: "assistant", content: "Part 2 summary." }, done: true }) + "\n",
        ];
        const stream = new ReadableStream({
          start(controller) {
            for (const l of lines) controller.enqueue(new TextEncoder().encode(l));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "application/x-ndjson" } });
      }
      return new Response("unexpected", { status: 404 });
    });

    const events: ChatStreamEvent[] = [];
    try {
      await executeChat({
        user: { id: uid, email: `${uid}@example.com`, name: "CompactUser", role: "user" },
        req: {
          conversationId: convId,
          message: "/compact",
          provider: "ollama",
          model: "qwen3:8b",
          mode: "chat",
        },
        emit: (e) => events.push(e),
      });

      const types = events.map((e) => e.type);
      const startIdx = types.indexOf("compaction_start");
      const deltaIdxs = types.reduce<number[]>((acc, t, idx) => (t === "compaction_delta" ? [...acc, idx] : acc), []);
      const doneIdx = types.indexOf("compaction_done");
      const trimmedIdx = types.indexOf("context_trimmed");

      expect(startIdx).toBeGreaterThan(-1);
      expect(deltaIdxs.length).toBeGreaterThanOrEqual(2);
      expect(doneIdx).toBeGreaterThan(deltaIdxs[deltaIdxs.length - 1]);
      expect(trimmedIdx).toBeGreaterThan(-1);

      const deltaText = events
        .filter((e): e is Extract<ChatStreamEvent, { type: "compaction_delta" }> => e.type === "compaction_delta")
        .map((e) => e.content)
        .join("");
      expect(deltaText).toBe("Part 1 summary. Part 2 summary.");

      const doneEvt = events[doneIdx] as Extract<ChatStreamEvent, { type: "compaction_done" }>;
      expect(doneEvt.via).toBe("command");
      expect(doneEvt.summaryMessage?.content).toContain("Part 1 summary. Part 2 summary.");
    } finally {
      fetchSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("does not block local ollama execution on refreshProviderModels and passes runtime num_ctx to /api/chat", async () => {
    const { db } = await import("@/lib/db");
    const providerAuth = await import("@/lib/ai/provider-auth");
    const { executeChat } = await import("@/lib/ai/executor");

    mocks.probeLocalModelContextWindow.mockResolvedValue({
      contextWindow: 32768,
      source: "ollama_ps",
      isLoaded: true,
    });

    const uid = `u-loc-${Date.now()}`;
    const convId = `conv-loc-${Date.now()}`;
    await db.user.create({
      data: { id: uid, email: `${uid}@example.com`, name: "LocalUser", role: "user" },
    });
    await db.conversation.create({
      data: { id: convId, userId: uid, title: "Local NumCtx", mode: "chat" },
    });

    vi.spyOn(providerAuth, "resolveProviderAuth").mockResolvedValue({
      provider: "ollama",
      apiKey: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      row: {
        id: "pk-loc",
        userId: uid,
        provider: "ollama",
        encryptedKey: "",
        baseUrl: null,
        models: JSON.stringify([{ id: "qwen3:14b", enabled: true }]),
        isActive: true,
      } as never,
    });

    let seenBody: Record<string, unknown> | undefined;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "http://127.0.0.1:11434/api/chat") {
        seenBody = JSON.parse(String(init?.body ?? "{}"));
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                JSON.stringify({ message: { role: "assistant", content: "Fast token" }, done: true }) + "\n",
              ),
            );
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "application/x-ndjson" } });
      }
      return new Response("unexpected", { status: 500 });
    });

    const events: ChatStreamEvent[] = [];
    try {
      await executeChat({
        user: { id: uid, email: `${uid}@example.com`, name: "LocalUser", role: "user" },
        req: {
          conversationId: convId,
          message: "hello local",
          provider: "ollama",
          model: "qwen3:14b",
          mode: "chat",
        },
        emit: (e) => events.push(e),
      });

      expect(mocks.refreshProviderModels).not.toHaveBeenCalled();
      expect((seenBody?.options as Record<string, unknown>)?.num_ctx).toBe(32768);
      const usageEvt = events.find((e): e is Extract<ChatStreamEvent, { type: "usage" }> => e.type === "usage");
      expect(usageEvt?.contextWindow).toBe(32768);
      expect(usageEvt?.maxInputTokens).toBeGreaterThan(0);
      expect(events.some((e) => e.type === "delta" && e.content === "Fast token")).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("streams real-time compaction events when auto-compact triggers on context threshold", async () => {
    const { db } = await import("@/lib/db");
    const providerAuth = await import("@/lib/ai/provider-auth");
    const { executeChat } = await import("@/lib/ai/executor");

    mocks.probeLocalModelContextWindow.mockResolvedValue({
      contextWindow: 1200,
      source: "llamacpp_props",
      isLoaded: true,
    });

    const uid = `u-auto-${Date.now()}`;
    const convId = `conv-auto-${Date.now()}`;
    await db.user.create({
      data: { id: uid, email: `${uid}@example.com`, name: "AutoCompact", role: "user" },
    });
    await db.conversation.create({
      data: { id: convId, userId: uid, title: "Auto Compact", mode: "chat" },
    });

    // Seed enough turns to exceed 75% of 1200 tokens while preserving tail turns
    const baseTs = Date.now() - 20_000;
    for (let i = 0; i < 6; i++) {
      await db.message.create({
        data: {
          conversationId: convId,
          role: i % 2 === 0 ? "user" : "assistant",
          content: `Auto turn ${i} ` + "detail ".repeat(45),
          createdAt: new Date(baseTs + i * 100),
        },
      });
    }

    vi.spyOn(providerAuth, "resolveProviderAuth").mockResolvedValue({
      provider: "lmstudio",
      apiKey: "lm-studio",
      baseUrl: "http://127.0.0.1:1234/v1",
      row: {
        id: "pk-auto",
        userId: uid,
        provider: "lmstudio",
        encryptedKey: "",
        baseUrl: null,
        models: JSON.stringify([{ id: "local-7b", enabled: true }]),
        isActive: true,
      } as never,
    });

    let callCount = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      callCount++;
      const payload =
        callCount === 1
          ? [
              'data: {"choices":[{"delta":{"content":"Auto summary A. "}}]}\n\n',
              'data: {"choices":[{"delta":{"content":"Auto summary B."}}]}\n\n',
              "data: [DONE]\n\n",
            ]
          : ['data: {"choices":[{"delta":{"content":"Final reply after compact."}}]}\n\n', "data: [DONE]\n\n"];
      const stream = new ReadableStream({
        start(controller) {
          for (const p of payload) controller.enqueue(new TextEncoder().encode(p));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    });

    const events: ChatStreamEvent[] = [];
    try {
      await executeChat({
        user: { id: uid, email: `${uid}@example.com`, name: "AutoCompact", role: "user" },
        req: {
          conversationId: convId,
          message: "continue working",
          provider: "lmstudio",
          model: "local-7b",
          mode: "chat",
        },
        emit: (e) => events.push(e),
      });

      expect(events.some((e) => e.type === "compaction_start" && (e.via === "auto" || e.via === "overflow"))).toBe(true);
      const compactDelta = events
        .filter((e): e is Extract<ChatStreamEvent, { type: "compaction_delta" }> => e.type === "compaction_delta")
        .map((e) => e.content)
        .join("");
      expect(compactDelta).toBe("Auto summary A. Auto summary B.");
      const compactDone = events.find(
        (e): e is Extract<ChatStreamEvent, { type: "compaction_done" }> => e.type === "compaction_done",
      );
      expect(["auto", "overflow"]).toContain(compactDone?.via);
      expect(compactDone?.summaryMessage?.content).toContain("Auto summary A. Auto summary B.");
      expect(events.some((e) => e.type === "delta" && e.content === "Final reply after compact.")).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });
});
