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

  it("streams /compact live compaction_start -> compaction_delta -> compaction_done without a trimmed badge event", async () => {
    const { db } = await import("@/lib/db");
    const providerAuth = await import("@/lib/ai/provider-auth");
    const { executeChat } = await import("@/lib/ai/executor");

    const uid = `u-cmp-${Date.now()}`;
    const convId = `conv-cmp-${Date.now()}`;
    await db.user.create({
      data: { id: uid, email: `${uid}@example.com` as any, name: "CompactUser", role: "user" },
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
        user: { id: uid, email: `${uid}@example.com`, name: "CompactUser", role: "user" } as any,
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
      // Compaction owns its summary row + ring update; the orange trimmed
      // badge is reserved for real middle-message truncation.
      expect(trimmedIdx).toBe(-1);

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

  it("/compact preserves read-then-edited file state in a hidden retained block", async () => {
    const { db } = await import("@/lib/db");
    const providerAuth = await import("@/lib/ai/provider-auth");
    const { executeChat } = await import("@/lib/ai/executor");

    const uid = `u-ret-${Date.now()}`;
    const convId = `conv-ret-${Date.now()}`;
    await db.user.create({
      data: { id: uid, email: `${uid}@example.com` as any, name: "RetainUser", role: "user" },
    });
    await db.conversation.create({
      data: { id: convId, userId: uid, title: "Retained Files", mode: "chat", provider: "ollama", model: "qwen3:8b" },
    });

    // Turn 1: read a file, then edit it - the post-edit content must survive
    // compaction even though both rows get summarized away.
    const fileContent = "export const feature = 1;\nexport const helper = 2;\n";
    const editedContent = "export const feature = 42;\nexport const helper = 2;\n";
    const baseTs = Date.now() - 30_000;
    await db.message.create({
      data: {
        conversationId: convId,
        role: "user",
        content: "Please read src/feature.ts then bump the feature constant.",
        createdAt: new Date(baseTs),
      },
    });
    await db.message.create({
      data: {
        conversationId: convId,
        role: "assistant",
        content: "",
        toolCalls: JSON.stringify([
          {
            id: "tc-read",
            name: "read_file",
            args: { path: "src/feature.ts" },
            status: "done",
            result: {
              path: "src/feature.ts",
              content: fileContent,
              lines: 2,
              totalLines: 2,
              startLine: 1,
              endLine: 2,
              truncated: false,
            },
          },
        ]),
        createdAt: new Date(baseTs + 100),
      },
    });
    await db.message.create({
      data: {
        conversationId: convId,
        role: "tool",
        toolCallId: "tc-read",
        content: `<tool_result tool="read_file" ok="true">File: src/feature.ts (68 bytes, 2 lines of 2)\n\n--- FILE CONTENT START ---\n${fileContent}--- FILE CONTENT END ---</tool_result>`,
        createdAt: new Date(baseTs + 200),
      },
    });
    await db.message.create({
      data: {
        conversationId: convId,
        role: "assistant",
        content: "",
        toolCalls: JSON.stringify([
          {
            id: "tc-edit",
            name: "edit_file",
            args: { path: "src/feature.ts", find: "feature = 1", replace: "feature = 42" },
            status: "done",
            result: { path: "src/feature.ts", occurrences: 1, newContent: editedContent },
          },
        ]),
        createdAt: new Date(baseTs + 300),
      },
    });
    await db.message.create({
      data: {
        conversationId: convId,
        role: "tool",
        toolCallId: "tc-edit",
        content:
          '<tool_result tool="edit_file" ok="true">Edited src/feature.ts - 1 replacement made. File updated successfully.</tool_result>',
        createdAt: new Date(baseTs + 400),
      },
    });
    // Substantive filler turns so the compaction cut summarizes the work rows.
    for (let i = 0; i < 6; i++) {
      await db.message.create({
        data: {
          conversationId: convId,
          role: i % 2 === 0 ? "user" : "assistant",
          content: `Follow-up turn ${i} with plenty of substance ${"detail ".repeat(40)}`,
          createdAt: new Date(baseTs + 1000 + i * 100),
        },
      });
    }

    vi.spyOn(providerAuth, "resolveProviderAuth").mockResolvedValue({
      provider: "ollama",
      apiKey: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      row: {
        id: "pk-ret",
        userId: uid,
        provider: "ollama",
        encryptedKey: "",
        baseUrl: null,
        models: JSON.stringify([{ id: "qwen3:8b", enabled: true, serverContextWindow: 16384 }]),
        isActive: true,
      } as never,
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              JSON.stringify({ message: { role: "assistant", content: "Summarized the feature work." }, done: true }) +
                "\n",
            ),
          );
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/x-ndjson" } });
    });

    const events: ChatStreamEvent[] = [];
    try {
      await executeChat({
        user: { id: uid, email: `${uid}@example.com`, name: "RetainUser", role: "user" } as any,
        req: {
          conversationId: convId,
          message: "/compact",
          provider: "ollama",
          model: "qwen3:8b",
          mode: "chat",
        },
        emit: (e) => events.push(e),
      });

      const doneEvt = events.find(
        (e): e is Extract<ChatStreamEvent, { type: "compaction_done" }> => e.type === "compaction_done",
      );
      expect(doneEvt).toBeDefined();
      const content = doneEvt?.summaryMessage?.content ?? "";
      expect(content).toContain("Summarized the feature work.");
      // The summary body is visible; the retained state rides hidden below it.
      expect(content).toContain("<retained_files>");
      expect(content).toContain("src/feature.ts");
      expect(content).toContain(editedContent);
      // The post-edit content wins over the stale pre-edit read.
      expect(content).not.toContain("feature = 1;\n");
      // The empty confirmation row was dropped (tool-call rows are empty by
      // design - only a bare stub without toolCalls indicates the bubble).
      const rows = await db.message.findMany({ where: { conversationId: convId }, orderBy: { createdAt: "asc" } });
      expect(
        rows.some((m) => m.role === "assistant" && (m.content ?? "").trim() === "" && !m.toolCalls),
      ).toBe(false);
    } finally {
      fetchSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("renders native tool calls into the /compact transcript with the canonical result path", async () => {
    const { db } = await import("@/lib/db");
    const providerAuth = await import("@/lib/ai/provider-auth");
    const { executeChat } = await import("@/lib/ai/executor");

    const uid = `u-tc-${Date.now()}`;
    const convId = `conv-tc-${Date.now()}`;
    await db.user.create({
      data: { id: uid, email: `${uid}@example.com` as any, name: "TcUser", role: "user" },
    });
    await db.conversation.create({
      data: { id: convId, userId: uid, title: "Tc Stream", mode: "chat", provider: "ollama", model: "qwen3:8b" },
    });
    const baseTs = Date.now() - 10_000;
    for (let i = 0; i < 6; i++) {
      await db.message.create({
        data: {
          conversationId: convId,
          role: i % 2 === 0 ? "user" : "assistant",
          content: `Turn ${i} substantive message details ${"word ".repeat(30)}`,
          createdAt: new Date(baseTs + i * 100),
          ...(i === 2
            ? {
                toolCalls: JSON.stringify([
                  {
                    id: "tc-artifact",
                    name: "create_artifact",
                    args: { path: "plan.md", content: "SECRET CONTENT SHOULD NOT LEAK" },
                    status: "done",
                    result: { path: "/data/artifacts/u1/conv/plan.md", isArtifact: true },
                  },
                ]),
              }
            : {}),
        },
      });
    }

    vi.spyOn(providerAuth, "resolveProviderAuth").mockResolvedValue({
      provider: "ollama",
      apiKey: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      row: {
        id: "pk-tc",
        userId: uid,
        provider: "ollama",
        encryptedKey: "",
        baseUrl: null,
        models: JSON.stringify([{ id: "qwen3:8b", enabled: true, serverContextWindow: 16384 }]),
        isActive: true,
      } as never,
    });

    let capturedBody = "";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/chat")) {
        capturedBody = typeof init?.body === "string" ? init.body : "";
        const lines = [
          JSON.stringify({ message: { role: "assistant", content: "Summary part. " }, done: false }) + "\n",
          JSON.stringify({ message: { role: "assistant", content: "More summary." }, done: true }) + "\n",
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

    try {
      await executeChat({
        user: { id: uid, email: `${uid}@example.com`, name: "TcUser", role: "user" } as any,
        req: {
          conversationId: convId,
          message: "/compact",
          provider: "ollama",
          model: "qwen3:8b",
          mode: "chat",
        },
        emit: () => {},
      });

      // The summarizer transcript must carry the tool call with the canonical
      // absolute result path (not the model-supplied relative args.path)…
      expect(capturedBody).toContain("create_artifact");
      expect(capturedBody).toContain("/data/artifacts/u1/conv/plan.md");
      // …and content-sized args must be dropped, not leaked into the summary.
      expect(capturedBody).not.toContain("SECRET CONTENT SHOULD NOT LEAK");
    } finally {
      fetchSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("persists the user row for slash commands so the optimistic bubble survives the end-of-stream refresh", async () => {
    const { db } = await import("@/lib/db");
    const { executeChat } = await import("@/lib/ai/executor");

    const uid = `u-cmd-${Date.now()}`;
    const convId = `conv-cmd-${Date.now()}`;
    const userMsgId = `msg-cmd-${Date.now()}`;
    await db.user.create({
      data: { id: uid, email: `${uid}@example.com` as any, name: "CmdUser", role: "user" },
    });
    await db.conversation.create({
      data: { id: convId, userId: uid, title: "Cmd Stream", mode: "chat", provider: "ollama", model: "qwen3:8b" },
    });

    const events: ChatStreamEvent[] = [];
    await executeChat({
      user: { id: uid, email: `${uid}@example.com`, name: "CmdUser", role: "user" } as any,
      req: {
        conversationId: convId,
        message: "/help",
        messageId: userMsgId,
        provider: "ollama",
        model: "qwen3:8b",
        mode: "chat",
      },
      emit: (e) => events.push(e),
    });

    // Order-independent: the slash path bumps the assistant row's createdAt
    // at the end of the turn, so createdAt ordering between the two rows is
    // not guaranteed — assert by role/id instead.
    const rows = await db.message.findMany({ where: { conversationId: convId } });
    expect(rows).toHaveLength(2);
    const userRow = rows.find((r) => r.role === "user");
    const assistantRow = rows.find((r) => r.role === "assistant");
    expect(userRow).toMatchObject({ id: userMsgId, content: "/help" });
    expect(assistantRow?.content).toContain("/clear");
    expect(events.some((e) => e.type === "done")).toBe(true);
  });

  it("emits throttled estimated usage during a long generation so the context meter moves live", async () => {
    const { db } = await import("@/lib/db");
    const providerAuth = await import("@/lib/ai/provider-auth");
    const { executeChat } = await import("@/lib/ai/executor");

    const uid = `u-live-${Date.now()}`;
    const convId = `conv-live-${Date.now()}`;
    await db.user.create({
      data: { id: uid, email: `${uid}@example.com` as any, name: "LiveUser", role: "user" },
    });
    await db.conversation.create({
      data: { id: convId, userId: uid, title: "Live Stream", mode: "chat", provider: "ollama", model: "qwen3:8b" },
    });

    vi.spyOn(providerAuth, "resolveProviderAuth").mockResolvedValue({
      provider: "ollama",
      apiKey: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      row: {
        id: "pk-live",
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
        const stream = new ReadableStream({
          start(controller) {
            const line = (content: string, done: boolean) =>
              controller.enqueue(new TextEncoder().encode(JSON.stringify({ message: { role: "assistant", content }, done }) + "\n"));
            line("word ".repeat(20), false);
            setTimeout(() => line("word ".repeat(20), false), 300);
            setTimeout(() => {
              line(" final", true);
              controller.close();
            }, 600);
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "application/x-ndjson" } });
      }
      return new Response("unexpected", { status: 404 });
    });

    const events: ChatStreamEvent[] = [];
    try {
      await executeChat({
        user: { id: uid, email: `${uid}@example.com`, name: "LiveUser", role: "user" } as any,
        req: { conversationId: convId, message: "hello", provider: "ollama", model: "qwen3:8b", mode: "chat" },
        emit: (e) => events.push(e),
      });
    } finally {
      fetchSpy.mockRestore();
      vi.restoreAllMocks();
    }

    const usages = events.filter((e): e is Extract<ChatStreamEvent, { type: "usage" }> => e.type === "usage");
    // Pre-stream estimate plus at least one live intra-generation estimate.
    expect(usages.length).toBeGreaterThanOrEqual(2);
    const live = usages.filter((u) => u.estimated === true);
    expect(live.length).toBeGreaterThanOrEqual(2);
    // Mid-generation estimates grow past the pre-stream reading…
    expect(Math.max(...live.map((u) => u.promptTokens))).toBeGreaterThan(live[0]!.promptTokens);
    // …and the settled final reading is the estimate itself, never 0.
    expect(live[live.length - 1]!.promptTokens).toBeGreaterThan(0);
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
      data: { id: uid, email: `${uid}@example.com` as any, name: "LocalUser", role: "user" },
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
        user: { id: uid, email: `${uid}@example.com`, name: "LocalUser", role: "user" } as any,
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

  it("emits queued_consumed when a queued turn enters the model call", async () => {
    const { db } = await import("@/lib/db");
    const providerAuth = await import("@/lib/ai/provider-auth");
    const { executeChat } = await import("@/lib/ai/executor");
    const { enqueueUserTurn } = await import("@/lib/ai/user-queue");

    mocks.probeLocalModelContextWindow.mockResolvedValue({
      contextWindow: 32768,
      source: "ollama_ps",
      isLoaded: true,
    });

    const uid = `u-q-${Date.now()}`;
    const convId = `conv-q-${Date.now()}`;
    const queuedId = `msg-q-${Date.now()}`;
    await db.user.create({
      data: { id: uid, email: `${uid}@example.com` as any, name: "QueueUser", role: "user" },
    });
    await db.conversation.create({
      data: { id: convId, userId: uid, title: "Queued Turn", mode: "chat" },
    });
    await db.message.create({
      data: {
        id: queuedId,
        conversationId: convId,
        role: "user",
        content: "queued follow-up question",
        createdAt: new Date(Date.now() + 1000),
      },
    });
    enqueueUserTurn(uid, convId, queuedId);

    vi.spyOn(providerAuth, "resolveProviderAuth").mockResolvedValue({
      provider: "ollama",
      apiKey: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      row: {
        id: "pk-q",
        userId: uid,
        provider: "ollama",
        encryptedKey: "",
        baseUrl: null,
        models: JSON.stringify([{ id: "qwen3:14b", enabled: true }]),
        isActive: true,
      } as never,
    });

    const seenBodies: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "http://127.0.0.1:11434/api/chat") {
        seenBodies.push(String(init?.body ?? ""));
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                JSON.stringify({ message: { role: "assistant", content: "Answering both" }, done: true }) + "\n",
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
        user: { id: uid, email: `${uid}@example.com`, name: "QueueUser", role: "user" } as any,
        req: {
          conversationId: convId,
          message: "hello local",
          provider: "ollama",
          model: "qwen3:14b",
          mode: "chat",
        },
        emit: (e) => events.push(e),
      });

      const consumed = events.find(
        (e): e is Extract<ChatStreamEvent, { type: "queued_consumed" }> => e.type === "queued_consumed",
      );
      expect(consumed?.ids).toEqual([queuedId]);
      // The queued text must actually be in the model call body — consumption
      // is defined by inclusion in truncatedHistory, not just cache presence.
      expect(seenBodies.some((b) => b.includes("queued follow-up question"))).toBe(true);
      const done = events.find((e): e is Extract<ChatStreamEvent, { type: "done" }> => e.type === "done" && !!e.final);
      expect(done?.queuedAnsweredIds).toContain(queuedId);
    } finally {
      fetchSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("continues a length-truncated prose answer instead of presenting it as final", async () => {
    const { db } = await import("@/lib/db");
    const providerAuth = await import("@/lib/ai/provider-auth");
    const { executeChat } = await import("@/lib/ai/executor");

    mocks.probeLocalModelContextWindow.mockResolvedValue({
      contextWindow: 32768,
      source: "ollama_ps",
      isLoaded: true,
    });

    const uid = `u-len-${Date.now()}`;
    const convId = `conv-len-${Date.now()}`;
    await db.user.create({
      data: { id: uid, email: `${uid}@example.com` as any, name: "LenUser", role: "user" },
    });
    await db.conversation.create({
      data: { id: convId, userId: uid, title: "Length Continuation", mode: "chat" },
    });
    vi.spyOn(providerAuth, "resolveProviderAuth").mockResolvedValue({
      provider: "ollama",
      apiKey: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      row: {
        id: "pk-len",
        userId: uid,
        provider: "ollama",
        encryptedKey: "",
        baseUrl: null,
        models: JSON.stringify([{ id: "qwen3:14b", enabled: true }]),
        isActive: true,
      } as never,
    });

    const bodies: string[] = [];
    let calls = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "http://127.0.0.1:11434/api/chat") {
        bodies.push(String(init?.body ?? ""));
        calls++;
        const lines =
          calls === 1
            ? [
                JSON.stringify({ message: { role: "assistant", content: "PART1 " }, done: false }) + "\n",
                JSON.stringify({ message: { role: "assistant", content: "" }, done: true, done_reason: "length" }) + "\n",
              ]
            : [
                JSON.stringify({ message: { role: "assistant", content: "PART2" }, done: true, done_reason: "stop" }) + "\n",
              ];
        const stream = new ReadableStream({
          start(controller) {
            for (const l of lines) controller.enqueue(new TextEncoder().encode(l));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "application/x-ndjson" } });
      }
      return new Response("unexpected", { status: 500 });
    });

    try {
      await executeChat({
        user: { id: uid, email: `${uid}@example.com`, name: "LenUser", role: "user" } as any,
        req: { conversationId: convId, message: "write a long thing", provider: "ollama", model: "qwen3:14b", mode: "chat" },
        emit: () => {},
      });

      expect(calls).toBe(2);
      // Second call sees chunk 1 in history plus the continuation instruction.
      expect(bodies[1]).toContain("PART1");
      expect(bodies[1]).toContain("Continue exactly from where you stopped");
      const rows = await db.message.findMany({ where: { conversationId: convId }, orderBy: { createdAt: "asc" } });
      const lastAssistant = [...rows].reverse().find((m) => m.role === "assistant");
      expect(lastAssistant?.content).toContain("PART1");
      expect(lastAssistant?.content).toContain("PART2");
    } finally {
      fetchSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("manual /compact reuses a held precomputed summary on exact prefix match", async () => {
    const { db } = await import("@/lib/db");
    const providerAuth = await import("@/lib/ai/provider-auth");
    const executor = await import("@/lib/ai/executor");
    const { executeChat, heldCompactions, applyCompactionWindow } = executor;
    const {
      estimateMessageTokens,
      resolveEffectiveMaxInputBudget,
      resolvePreserveRecentBudget,
      planCompactionCut,
      compactionPrefixKey,
    } = await import("@/lib/ai/context");

    const uid = `u-held-${Date.now()}`;
    const convId = `conv-held-${Date.now()}`;
    await db.user.create({
      data: { id: uid, email: `${uid}@example.com` as any, name: "HeldUser", role: "user" },
    });
    await db.conversation.create({
      data: { id: convId, userId: uid, title: "Held Swap", mode: "chat", provider: "ollama", model: "qwen3:8b" },
    });
    // getModelContextWindow reads the DB provider row — seed the same cap.
    await db.providerKey.create({
      data: {
        userId: uid,
        provider: "ollama",
        encryptedKey: "",
        keyHint: "test",
        models: JSON.stringify([{ id: "qwen3:8b", enabled: true, serverContextWindow: 1200 }]),
      },
    });
    const baseTs = Date.now() - 10_000;
    for (let i = 0; i < 6; i++) {
      await db.message.create({
        data: {
          conversationId: convId,
          role: i % 2 === 0 ? "user" : "assistant",
          content: `Turn ${i} substantive message details ${"word ".repeat(60)}`,
          createdAt: new Date(baseTs + i * 100),
        },
      });
    }

    // Compute the exact plan the manual handler will compute, then seed held.
    // (The handler persists the "/compact" user row but excludes it from the
    // window, so the handler window is exactly the seeded history.)
    const seeded = await db.message.findMany({ where: { conversationId: convId }, orderBy: { createdAt: "asc" } });
    const window = applyCompactionWindow(seeded as never);
    const estimate = (m: (typeof window)[number]): number =>
      estimateMessageTokens(
        {
          role: (m as { role: string }).role,
          content: (m as { content: string }).content,
          toolCalls: (m as never as { toolCalls?: unknown }).toolCalls as never,
          thinking: (m as never as { thinking?: string }).thinking,
          attachments: (m as never as { attachments?: string }).attachments as never,
          createdAt: (m as { createdAt?: Date }).createdAt,
        },
        "qwen3:8b",
      );
    const preserveBudget = resolvePreserveRecentBudget(
      resolveEffectiveMaxInputBudget({ contextWindow: 1200, contextConfig: {} }) ?? 1200,
    );
    const plan = planCompactionCut(window as never[], preserveBudget, { tailTurns: 2, estimate: estimate as never });
    expect(plan.droppedMsgs.length).toBeGreaterThanOrEqual(2);
    heldCompactions.set(convId, {
      key: compactionPrefixKey(window as never, plan.cutIndex),
      promise: Promise.resolve("HELD SUMMARY TEXT"),
      abort: new AbortController(),
    } as never);

    vi.spyOn(providerAuth, "resolveProviderAuth").mockResolvedValue({
      provider: "ollama",
      apiKey: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      row: {
        id: "pk-held",
        userId: uid,
        provider: "ollama",
        encryptedKey: "",
        baseUrl: null,
        models: JSON.stringify([{ id: "qwen3:8b", enabled: true, serverContextWindow: 1200 }]),
        isActive: true,
      } as never,
    });

    let summaryFetchCalls = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/chat")) {
        summaryFetchCalls++;
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                JSON.stringify({ message: { role: "assistant", content: "FRESH SUMMARY" }, done: true }) + "\n",
              ),
            );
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
        user: { id: uid, email: `${uid}@example.com`, name: "HeldUser", role: "user" } as any,
        req: { conversationId: convId, message: "/compact", provider: "ollama", model: "qwen3:8b", mode: "chat" },
        emit: (e) => events.push(e),
      });
      // Held summary swapped in — the summarizer was never invoked.
      expect(summaryFetchCalls).toBe(0);
      const doneEvt = events.find(
        (e): e is Extract<ChatStreamEvent, { type: "compaction_done" }> => e.type === "compaction_done",
      );
      expect(doneEvt?.summaryMessage?.content).toContain("HELD SUMMARY TEXT");
      expect(heldCompactions.has(convId)).toBe(false);
    } finally {
      heldCompactions.delete(convId);
      fetchSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("retries a hot summary provider without duplicating streamed deltas", async () => {
    const { db } = await import("@/lib/db");
    const providerAuth = await import("@/lib/ai/provider-auth");
    const { executeChat } = await import("@/lib/ai/executor");

    const uid = `u-retry-${Date.now()}`;
    const convId = `conv-retry-${Date.now()}`;
    await db.user.create({
      data: { id: uid, email: `${uid}@example.com` as any, name: "RetryUser", role: "user" },
    });
    await db.conversation.create({
      data: { id: convId, userId: uid, title: "Retry Summary", mode: "chat", provider: "ollama", model: "qwen3:8b" },
    });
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
        id: "pk-retry",
        userId: uid,
        provider: "ollama",
        encryptedKey: "",
        baseUrl: null,
        models: JSON.stringify([{ id: "qwen3:8b", enabled: true, serverContextWindow: 16384 }]),
        isActive: true,
      } as never,
    });

    let calls = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/chat")) {
        calls++;
        if (calls === 1) return new Response("Service Unavailable", { status: 503 });
        const lines = [
          JSON.stringify({ message: { role: "assistant", content: "Recovered summary. " }, done: false }) + "\n",
          JSON.stringify({ message: { role: "assistant", content: "Done." }, done: true }) + "\n",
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
        user: { id: uid, email: `${uid}@example.com`, name: "RetryUser", role: "user" } as any,
        req: { conversationId: convId, message: "/compact", provider: "ollama", model: "qwen3:8b", mode: "chat" },
        emit: (e) => events.push(e),
      }, );
      expect(calls).toBeGreaterThanOrEqual(2);
      const deltaText = events
        .filter((e): e is Extract<ChatStreamEvent, { type: "compaction_delta" }> => e.type === "compaction_delta")
        .map((e) => e.content)
        .join("");
      // Only the successful attempt's text — no duplicated partial attempts.
      expect(deltaText).toBe("Recovered summary. Done.");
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
      data: { id: uid, email: `${uid}@example.com` as any, name: "AutoCompact", role: "user" },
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
        user: { id: uid, email: `${uid}@example.com`, name: "AutoCompact", role: "user" } as any,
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
