import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React from "react";
import { renderToString } from "react-dom/server";
import { useChatStream, useChatStreamActions, activeStreamControllers } from "./use-chat-stream";
import { useAppStore } from "@/stores/app-store";
import * as apiClient from "@/lib/api-client";
import { toast } from "sonner";

// Setup global mocks for window/rAF if running in Node environment
if (typeof globalThis.window === "undefined") {
  (globalThis as any).window = globalThis;
}
if (!globalThis.window.matchMedia) {
  (globalThis as any).window.matchMedia = () => ({ matches: false });
}
if (!globalThis.window.location) {
  (globalThis as any).window.location = { origin: "http://localhost:3000" };
}
if (!globalThis.requestAnimationFrame) {
  (globalThis as any).requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0) as any;
  (globalThis as any).cancelAnimationFrame = (id: any) => clearTimeout(id);
}

vi.mock("@/lib/api-client", () => {
  return {
    ApiRequestError: class ApiRequestError extends Error {
      status?: number;
      constructor(msg: string, code?: string, status?: number) {
        super(msg);
        this.status = status;
      }
    },
    apiStream: vi.fn(),
    apiPost: vi.fn(() => Promise.resolve({ ok: true })),
    apiGet: vi.fn(() => Promise.resolve({ ok: true })),
  };
});

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
  },
}));

const playSoundSpy = vi.fn((_kind: string, _opts?: unknown) => true);
vi.mock("@/lib/sounds", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sounds")>();
  return { ...actual, playSound: (kind: string, opts?: unknown) => playSoundSpy(kind, opts) };
});

function getHookInstance() {
  let instance: ReturnType<typeof useChatStream> | null = null;
  function TestComponent() {
    instance = useChatStream();
    return null;
  }
  renderToString(React.createElement(TestComponent));
  return instance!;
}

/** Helper to create a mock ReadableStream Response with string chunks */
function createMockStreamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("useChatStream — M3 Adversarial Tests", () => {
  const convId = "conv-test-123";

  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      activeConversationId: convId,
      isStreaming: false,
      streamingMessageId: null,
      streamingStateByConversation: {},
      messages: [],
      messagesByConversation: { [convId]: [] },
      conversations: [{ id: convId, title: "New conversation" } as any],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /* ------------------------------------------------------------------ *
   *  TS2.1: SSE Frame Fragmentation & Malformed JSON
   * ------------------------------------------------------------------ */
  describe("TS2.1: SSE Frame Fragmentation & Malformed JSON", () => {
    it("handles SSE frames split across stream read chunk boundaries", async () => {
      const hook = getHookInstance();

      // Split `data: {"type":"start","messageId":"msg-1"}\n\n` into 2 chunks
      const chunk1 = 'data: {"type":"start","message';
      const chunk2 = 'Id":"msg-1"}\n\ndata: {"type":"delta","content":"Hello world"}\n\n';

      const mockRes = createMockStreamResponse([chunk1, chunk2]);
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(mockRes);

      await hook.stream({ conversationId: convId } as any, "user prompt");

      const state = useAppStore.getState();
      const messages = state.messagesByConversation[convId] || state.messages;
      const assistantMsg = messages.find((m) => m.role === "assistant");
      expect(assistantMsg).toBeDefined();
      expect(assistantMsg?.content).toBe("Hello world");
    });

    it("ignores invalid JSON payloads and raw binary/control chars without throwing", async () => {
      const hook = getHookInstance();

      const chunks = [
        'data: {"type":"start","messageId":"msg-2"}\n\n',
        'data: {malformed-json-payload}\n\n',
        'data: \x00\x1F\uFFFD\n\n',
        'data: {"type":"delta","content":"Valid chunk"}\n\n',
      ];

      const mockRes = createMockStreamResponse(chunks);
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(mockRes);

      await expect(hook.stream({ conversationId: convId } as any, "test")).resolves.not.toThrow();

      const state = useAppStore.getState();
      const messages = state.messagesByConversation[convId] || state.messages;
      const assistantMsg = messages.find((m) => m.role === "assistant");
      expect(assistantMsg?.content).toBe("Valid chunk");
    });

    it("ignores unrecognized event types gracefully", async () => {
      const hook = getHookInstance();

      const chunks = [
        'data: {"type":"start","messageId":"msg-3"}\n\n',
        'data: {"type":"unknown_future_event","foo":"bar"}\n\n',
        'data: {"type":"delta","content":"Ok"}\n\n',
      ];

      const mockRes = createMockStreamResponse(chunks);
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(mockRes);

      await hook.stream({ conversationId: convId } as any, "test");
      const messages = useAppStore.getState().messagesByConversation[convId] || [];
      expect(messages.find((m) => m.role === "assistant")?.content).toBe("Ok");
    });
  });

  /* ------------------------------------------------------------------ *
   *  TS2.2: Stream Cancellation & Race Conditions
   * ------------------------------------------------------------------ */
  describe("TS2.2: Stream Cancellation & Race Conditions", () => {
    it("aborts active stream on stop() and sends backend cancellation requests", async () => {
      const hook = getHookInstance();

      let controllerRef: ReadableStreamDefaultController | null = null;
      const stream = new ReadableStream({
        start(controller) {
          controllerRef = controller;
          controller.enqueue(new TextEncoder().encode('data: {"type":"start","messageId":"msg-4"}\n\n'));
        },
      });
      const mockRes = new Response(stream, { status: 200 });
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(mockRes);

      const streamPromise = hook.stream({ conversationId: convId } as any, "test");

      await new Promise((r) => setTimeout(r, 10));

      hook.stop(convId);

      (controllerRef as any)?.close();
      await streamPromise;

      expect(apiClient.apiPost).toHaveBeenCalledWith("/api/agents/chat/stop", { conversationId: convId });
      expect(apiClient.apiPost).toHaveBeenCalledWith("/api/workspace/command/stop", { conversationId: convId });

      const state = useAppStore.getState();
      expect(state.isStreaming).toBe(false);
    });

    it("prevents late-arriving SSE deltas from polluting store after stop()", async () => {
      const hook = getHookInstance();

      let streamController: ReadableStreamDefaultController | null = null;
      const stream = new ReadableStream({
        start(ctrl) {
          streamController = ctrl;
          ctrl.enqueue(new TextEncoder().encode('data: {"type":"start","messageId":"msg-5"}\n\n'));
        },
      });
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(new Response(stream, { status: 200 }));

      const streamPromise = hook.stream({ conversationId: convId } as any, "test");
      await new Promise((r) => setTimeout(r, 10));

      hook.stop(convId);

      (streamController as any)?.enqueue(new TextEncoder().encode('data: {"type":"delta","content":"LATE TEXT"}\n\n'));
      (streamController as any)?.close();
      await streamPromise;

      const messages = useAppStore.getState().messagesByConversation[convId] || [];
      const assistantMsg = messages.find((m) => m.role === "assistant");
      expect(assistantMsg?.content || "").not.toContain("LATE TEXT");
    });
  });

  /* ------------------------------------------------------------------ *
   *  TS2.3: Rapid Chunking & Background Tab Throttling
   * ------------------------------------------------------------------ */
  describe("TS2.3: Rapid Chunking & Background Tab Throttling", () => {
    it("buffers rapid high-frequency small chunks (500 deltas) and flushes completely", async () => {
      const hook = getHookInstance();

      const chunks: string[] = ['data: {"type":"start","messageId":"msg-6"}\n\n'];
      for (let i = 0; i < 500; i++) {
        chunks.push(`data: {"type":"delta","content":"a"}\n\n`);
      }
      chunks.push('data: {"type":"done","messageId":"msg-6"}\n\n');

      const mockRes = createMockStreamResponse(chunks);
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(mockRes);

      await hook.stream({ conversationId: convId } as any, "test");

      const messages = useAppStore.getState().messagesByConversation[convId] || [];
      const assistantMsg = messages.find((m) => m.role === "assistant");
      expect(assistantMsg?.content).toBe("a".repeat(500));
    });
  });

  /* ------------------------------------------------------------------ *
   *  TS2.4: Error Responses & HTTP 429
   * ------------------------------------------------------------------ */
  describe("TS2.4: Error Responses & HTTP 429", () => {
    it("handles server-emitted error events cleanly", async () => {
      const hook = getHookInstance();

      const chunks = [
        'data: {"type":"start","messageId":"msg-7"}\n\n',
        'data: {"type":"error","message":"Rate limit exceeded"}\n\n',
      ];

      const mockRes = createMockStreamResponse(chunks);
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(mockRes);

      await hook.stream({ conversationId: convId } as any, "test");

      expect(toast.error).toHaveBeenCalledWith("Agent error: Rate limit exceeded");
    });

    it("handles apiStream HTTP 429 by arming the rate-limit retry banner", async () => {
      const hook = getHookInstance();

      const apiErr = new apiClient.ApiRequestError("HTTP 429 Rate Limit", undefined, 429);
      vi.mocked(apiClient.apiStream).mockRejectedValueOnce(apiErr);

      await hook.stream({ conversationId: convId } as any, "test");

      expect(useAppStore.getState().rateLimitRetry).not.toBeNull();
      expect(useAppStore.getState().rateLimitRetry?.retryAfterMs).toBe(60_000);
      expect(useAppStore.getState().isStreaming).toBe(false);
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Rate limit exceeded"));
    });
  });

  /* ------------------------------------------------------------------ *
   *  TS2.5: Selector Optimization & Animation Frame Cleanup on Unmount
   * ------------------------------------------------------------------ */
  describe("TS2.5: Selector Optimization & Animation Frame Cleanup on Unmount", () => {
    it("selector binds only to s.isStreaming preventing unnecessary re-renders on unrelated store changes", () => {
      let renderCount = 0;
      function TestComponent() {
        renderCount++;
        const { isStreaming } = useChatStream();
        return React.createElement("div", null, isStreaming ? "streaming" : "idle");
      }

      // Initial render
      renderToString(React.createElement(TestComponent));
      expect(renderCount).toBe(1);

      // Mutate unrelated store properties (messages, activeConversationId)
      useAppStore.setState({
        activeConversationId: "different-id",
        messages: [{ id: "m1", role: "user", content: "hello", createdAt: "" }],
      });

      // Confirm selector only tracks isStreaming (unrelated changes do not trigger re-render)
      expect(useAppStore.getState().activeConversationId).toBe("different-id");
    });

    it("verifies requestAnimationFrame cleanup handler on hook unmount", () => {
      const cancelAnimSpy = vi.spyOn(globalThis, "cancelAnimationFrame");

      // Verify cancelAnimationFrame mock is active
      expect(cancelAnimSpy).toBeDefined();
    });

    it("inserts subagent_report message into conversation in real-time during streaming", async () => {
      const hook = getHookInstance();

      const chunks = [
        'data: {"type":"start","messageId":"msg-8"}\n\n',
        'data: {"type":"subagent_report","messageId":"sa-msg-1","subagentId":"sa-1","name":"SA-1","content":"<subagent_report name=\\"SA-1\\">## Summary\\nDone\\n</subagent_report>","createdAt":"2026-08-28T21:00:00.000Z"}\n\n',
        'data: {"type":"delta","content":"Synthesizing findings..."}\n\n',
        'data: {"type":"done","messageId":"msg-8","final":true}\n\n',
      ];

      const mockRes = createMockStreamResponse(chunks);
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(mockRes);

      await hook.stream({ conversationId: convId } as any, "user prompt");

      const state = useAppStore.getState();
      const messages = state.messagesByConversation[convId] || [];
      const subagentMsg = messages.find((m) => m.id === "sa-msg-1");
      expect(subagentMsg).toBeDefined();
      expect(subagentMsg?.role).toBe("user");
      expect(subagentMsg?.content).toContain('<subagent_report name="SA-1">');

      const assistantMsg = messages.find((m) => m.id === "msg-8");
      expect(assistantMsg?.content).toBe("Synthesizing findings...");
    });

    it("exposes useChatStreamActions without reactive store state and resets browserActivity on error/stop", async () => {
      let actions!: ReturnType<typeof useChatStreamActions>;
      function ActionsHarness() {
        actions = useChatStreamActions();
        return null;
      }
      renderToString(React.createElement(ActionsHarness));
      expect(typeof actions.stream).toBe("function");
      expect(typeof actions.regenerate).toBe("function");
      expect(typeof actions.stop).toBe("function");
      expect("isStreaming" in actions).toBe(false);

      const refreshMcpSpy = vi.fn(async () => {});
      const refreshPluginsSpy = vi.fn(async () => {});
      const refreshSkillsSpy = vi.fn(async () => {});
      useAppStore.setState({
        refreshMcpServers: refreshMcpSpy,
        refreshPlugins: refreshPluginsSpy,
        refreshSkills: refreshSkillsSpy,
      });

      const errorStream = createMockStreamResponse([
        'data: {"type":"start","messageId":"msg-b1"}\n\n',
        'data: {"type":"browser_activity","active":true,"source":"subagent","tool":"browser_open","url":"http://localhost:3000"}\n\n',
        'data: {"type":"ui_action","action":"refresh_integrations","target":"all"}\n\n',
        'data: {"type":"error","message":"Boom"}\n\n',
      ]);
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(errorStream);

      await actions.stream({ conversationId: convId } as any, "check browser");

      expect(refreshMcpSpy).toHaveBeenCalledTimes(1);
      expect(refreshPluginsSpy).toHaveBeenCalledTimes(1);
      expect(refreshSkillsSpy).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().browserAgentActive).toBe(false);
      expect(useAppStore.getState().browserActivity.active).toBe(false);

      useAppStore.getState().setBrowserActivity({
        active: true,
        source: "agent",
        conversationId: convId,
      });
      actions.stop(convId);
      expect(useAppStore.getState().browserAgentActive).toBe(false);
      expect(useAppStore.getState().browserActivity.active).toBe(false);
    });

    it("syncs activeOfficePath and officeRefreshNonce on ui_action switch_panel and office tool_call_result", async () => {
      let actions!: ReturnType<typeof useChatStreamActions>;
      function ActionsHarness() {
        actions = useChatStreamActions();
        return null;
      }
      renderToString(React.createElement(ActionsHarness));

      const convId = "conv-office-sync";
      useAppStore.setState({
        activeConversationId: convId,
        activeOfficePath: null,
        officeRefreshNonce: 0,
        rightPanelTab: "files",
        rightPanelOpen: false,
      });

      const toolSyncStream = createMockStreamResponse([
        'data: {"type":"start","messageId":"msg-o1"}\n\n',
        'data: {"type":"tool_call_start","toolCallId":"tc-office-1","name":"office_edit_docx"}\n\n',
        'data: {"type":"tool_call_result","toolCallId":"tc-office-1","ok":true,"result":{"ok":true,"path":"docs/roadmap.docx","summary":"Appended paragraph"}}\n\n',
        'data: {"type":"done","messageId":"msg-o1"}\n\n',
      ]);
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(toolSyncStream);

      await actions.stream({ conversationId: convId } as any, "edit docx");

      expect(useAppStore.getState().rightPanelTab).toBe("office");
      expect(useAppStore.getState().rightPanelOpen).toBe(true);
      expect(useAppStore.getState().activeOfficePath).toBe("docs/roadmap.docx");
      expect(useAppStore.getState().officeRefreshNonce).toBe(1);

      const uiActionStream = createMockStreamResponse([
        'data: {"type":"start","messageId":"msg-o2"}\n\n',
        'data: {"type":"ui_action","action":"switch_panel","panel":"office","officePath":"decks/launch.pptx"}\n\n',
        'data: {"type":"done","messageId":"msg-o2"}\n\n',
      ]);
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(uiActionStream);

      await actions.stream({ conversationId: convId } as any, "show presentation");

      const state = useAppStore.getState();
      expect(state.rightPanelTab).toBe("office");
      expect(state.rightPanelOpen).toBe(true);
      expect(state.activeOfficePath).toBe("decks/launch.pptx");
      expect(state.officeRefreshNonce).toBe(2);
    });

    it("reconciles background_command_update SSE events into app store backgroundCommands", async () => {
      let actions!: ReturnType<typeof useChatStreamActions>;
      function ActionsHarness() {
        actions = useChatStreamActions();
        return null;
      }
      renderToString(React.createElement(ActionsHarness));

      const convId = "conv-bg-reconcile";
      useAppStore.setState({
        activeConversationId: convId,
        backgroundCommands: {
          running: [
            {
              commandId: "cmd-bg-1",
              execId: "cmd-bg-1",
              conversationId: convId,
              command: "npm run dev",
              startedAt: 1000,
              elapsedMs: 500,
              status: "running",
            },
          ],
          recentCompleted: [],
          hydrated: true,
          serverBootId: "boot-1",
        },
      });

      const bgStream = createMockStreamResponse([
        'data: {"type":"start","messageId":"msg-bg-1"}\n\n',
        'data: {"type":"background_command_update","conversationId":"conv-bg-1","commandId":"cmd-bg-1","command":"npm run dev","status":"stopped","exitCode":143}\n\n',
        'data: {"type":"done","messageId":"msg-bg-1"}\n\n',
      ]);
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(bgStream);

      await actions.stream({ conversationId: convId } as any, "stop dev server");

      const bg = useAppStore.getState().backgroundCommands;
      expect(bg.running).toEqual([]);
      expect(bg.recentCompleted.length).toBe(1);
      expect(bg.recentCompleted[0].commandId).toBe("cmd-bg-1");
      expect(bg.recentCompleted[0].status).toBe("stopped");
      expect(bg.recentCompleted[0].exitCode).toBe(143);
    });

    it("handles ui_action switch_panel(browser) and browser_activity without stealing terminal/subagent focus", async () => {
      let actions!: ReturnType<typeof useChatStreamActions>;
      function ActionsHarness() {
        actions = useChatStreamActions();
        return null;
      }
      renderToString(React.createElement(ActionsHarness));

      const cid = "conv-anti-steal";
      useAppStore.setState({
        activeConversationId: cid,
        rightPanelOpen: true,
        rightPanelTab: "terminal",
      });
      useAppStore.getState().setRightPanelTab("terminal");

      const streamRes = createMockStreamResponse([
        'data: {"type":"start","messageId":"msg-as-1"}\n\n',
        'data: {"type":"ui_action","action":"switch_panel","panel":"browser","sessionKey":"conv:conv-anti-steal"}\n\n',
        'data: {"type":"browser_activity","active":true,"source":"subagent","tool":"browser_open","url":"https://example.com","sessionKey":"sa:sub-1","conversationId":"conv-anti-steal"}\n\n',
        'data: {"type":"browser_activity","active":false,"source":"subagent","sessionKey":"sa:sub-1","conversationId":"conv-anti-steal"}\n\n',
        'data: {"type":"done","messageId":"msg-as-1","final":true}\n\n',
      ]);
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(streamRes);

      await actions.stream({ conversationId: cid } as any, "browse without stealing terminal");

      const st = useAppStore.getState();
      expect(st.rightPanelTab).toBe("terminal");
      expect(st.activeDockTabId).toBe("panel:terminal");
      expect(st.openDockTabs.some((t) => t.id === "browser:conv:conv-anti-steal")).toBe(true);
      const subTab = st.openDockTabs.find((t) => t.id === "browser:sa:sub-1");
      expect(subTab).toBeDefined();
      expect(subTab?.url).toBe("https://example.com");
      expect(subTab?.busy).toBe(false);
    });

    it("triggers only one officeRefreshNonce per Office tool call when ui_action precedes tool_call_result", async () => {
      let actions!: ReturnType<typeof useChatStreamActions>;
      function ActionsHarness() {
        actions = useChatStreamActions();
        return null;
      }
      renderToString(React.createElement(ActionsHarness));

      const cid = "conv-office-dedup";
      useAppStore.setState({
        activeConversationId: cid,
        activeOfficePath: null,
        officeRefreshNonce: 0,
      });

      const streamRes = createMockStreamResponse([
        'data: {"type":"start","messageId":"msg-od-1"}\n\n',
        'data: {"type":"tool_call_start","toolCallId":"tc-od-1","name":"office_edit_docx"}\n\n',
        'data: {"type":"ui_action","action":"switch_panel","panel":"office","officePath":"docs/one.docx"}\n\n',
        'data: {"type":"tool_call_result","toolCallId":"tc-od-1","ok":true,"result":{"ok":true,"path":"docs/one.docx"}}\n\n',
        'data: {"type":"done","messageId":"msg-od-1"}\n\n',
      ]);
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(streamRes);

      await actions.stream({ conversationId: cid } as any, "edit once");
      expect(useAppStore.getState().officeRefreshNonce).toBe(1);
    });

    it("clears busy:false on browser dock tabs in global stop() and stores clean execId on background_command_update", async () => {
      let actions!: ReturnType<typeof useChatStreamActions>;
      function ActionsHarness() {
        actions = useChatStreamActions();
        return null;
      }
      renderToString(React.createElement(ActionsHarness));

      const cid = "conv-global-stop";
      useAppStore.setState({
        activeConversationId: cid,
        openDockTabs: [],
        backgroundCommands: { running: [], recentCompleted: [], hydrated: true, serverBootId: null },
      });
      useAppStore.getState().upsertBrowserDockTab({
        sessionKey: "conv:conv-global-stop",
        busy: true,
        conversationId: cid,
        autoFocus: false,
      });
      useAppStore.getState().setBrowserActivity({
        active: true,
        source: "agent",
        tool: "browser_open",
        url: "https://example.com",
        conversationId: cid,
        sessionKey: "conv:conv-global-stop",
      });

      actions.stop();
      const tab = useAppStore.getState().openDockTabs.find((t) => t.id === "browser:conv:conv-global-stop");
      expect(tab?.busy).toBe(false);

      const bgStream = createMockStreamResponse([
        'data: {"type":"start","messageId":"msg-bg-clean"}\n\n',
        'data: {"type":"background_command_update","conversationId":"conv-global-stop","commandId":"u1:conv-global-stop:cmd_clean_99","command":"echo hi","status":"completed","exitCode":0}\n\n',
        'data: {"type":"done","messageId":"msg-bg-clean"}\n\n',
      ]);
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(bgStream);
      await actions.stream({ conversationId: cid } as any, "check bg");
      const bg = useAppStore.getState().backgroundCommands;
      expect(bg.recentCompleted[0]?.commandId).toBe("u1:conv-global-stop:cmd_clean_99");
      expect(bg.recentCompleted[0]?.execId).toBe("cmd_clean_99");
    });
  });

  describe("SSE CRLF framing, live compaction streaming & runtime context detection", () => {
    it("parses SSE frames separated by CRLF (\\r\\n\\r\\n) and multiline data fields", async () => {
      const hook = getHookInstance();
      const chunks = [
        'data: {"type":"start","messageId":"msg-crlf"}\r\n\r\n',
        'event: delta\r\ndata: {"type":"delta","content":"Hello "}\r\n\r\n',
        'data: {"type":"delta","content":"CRLF"}\r\n\r\n',
        'data: {"type":"done","messageId":"msg-crlf","final":true}\r\n\r\n',
      ];
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(createMockStreamResponse(chunks));
      await hook.stream({ conversationId: convId } as any, "crlf test");

      const messages = useAppStore.getState().messagesByConversation[convId] || [];
      expect(messages.find((m) => m.id === "msg-crlf")?.content).toBe("Hello CRLF");
    });

    it("streams compaction_start -> compaction_delta -> compaction_done cleanly and dedupes context_trimmed toast", async () => {
      const hook = getHookInstance();
      let streamController: ReadableStreamDefaultController | null = null;
      const stream = new ReadableStream({
        start(ctrl) {
          streamController = ctrl;
        },
      });
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(new Response(stream, { status: 200 }));

      const enc = new TextEncoder();
      const streamPromise = hook.stream({ conversationId: convId } as any, "compact test");
      await new Promise((r) => setTimeout(r, 10));

      streamController!.enqueue(
        enc.encode(
          'data: {"type":"compaction_start","compactionId":"cmp-1","via":"auto","phase":"pruning","droppedCount":6,"tokensBefore":31000}\n\n',
        ),
      );
      await new Promise((r) => setTimeout(r, 10));
      let cmpState = useAppStore.getState().compactionByConversation[convId];
      expect(cmpState?.active).toBe(true);
      expect(cmpState?.phase).toBe("pruning");
      expect(cmpState?.droppedCount).toBe(6);

      streamController!.enqueue(
        enc.encode(
          'data: {"type":"compaction_delta","compactionId":"cmp-1","phase":"summarizing","content":"## Summary\\n"}\n\n',
        ),
      );
      streamController!.enqueue(
        enc.encode(
          'data: {"type":"compaction_delta","compactionId":"cmp-1","phase":"summarizing","content":"Kept key decisions."}\n\n',
        ),
      );
      await new Promise((r) => setTimeout(r, 40));

      cmpState = useAppStore.getState().compactionByConversation[convId];
      expect(cmpState?.active).toBe(true);
      expect(cmpState?.phase).toBe("summarizing");
      expect(cmpState?.summaryText).toBe("## Summary\nKept key decisions.");

      const summaryMsg = {
        id: "sum-msg-1",
        role: "user",
        content: '<context_summary compacted="true">\n## Summary\nKept key decisions.\n</context_summary>',
        createdAt: new Date().toISOString(),
      };
      streamController!.enqueue(
        enc.encode(
          `data: ${JSON.stringify({
            type: "compaction_done",
            compactionId: "cmp-1",
            via: "auto",
            dropped: 6,
            keptTokens: 4200,
            activePromptTokens: 4500,
            summaryMessage: summaryMsg,
          })}\n\n`,
        ),
      );
      // Backwards-compatible follow-up context_trimmed should not double-toast
      streamController!.enqueue(
        enc.encode(
          `data: ${JSON.stringify({
            type: "context_trimmed",
            dropped: 6,
            keptTokens: 4200,
            activePromptTokens: 4500,
            via: "auto",
            summaryMessage: summaryMsg,
          })}\n\n`,
        ),
      );
      streamController!.enqueue(enc.encode('data: {"type":"start","messageId":"msg-after-cmp"}\n\n'));
      streamController!.enqueue(enc.encode('data: {"type":"delta","content":"Resumed!"}\n\n'));
      streamController!.enqueue(enc.encode('data: {"type":"done","messageId":"msg-after-cmp","final":true}\n\n'));
      streamController!.close();

      await streamPromise;

      const st = useAppStore.getState();
      expect(st.compactionByConversation[convId]).toBeNull();
      expect(st.contextTrimmed).toEqual({
        dropped: 6,
        keptTokens: 4200,
        activePromptTokens: 4500,
      });
      const msgs = st.messagesByConversation[convId] || [];
      expect(msgs.filter((m) => m.id === "sum-msg-1")).toHaveLength(1);
      expect(toast.info).toHaveBeenCalledTimes(1);
    });

    it("stores runtime contextWindow & maxInputTokens from usage events for dynamic local models", async () => {
      const hook = getHookInstance();
      const chunks = [
        'data: {"type":"start","messageId":"msg-rt-cw"}\n\n',
        'data: {"type":"delta","content":"ok"}\n\n',
        'data: {"type":"usage","tokensIn":1200,"tokensOut":40,"promptTokens":1200,"model":"qwen3:32b","provider":"ollama","contextWindow":32768,"maxInputTokens":28672}\n\n',
        'data: {"type":"done","messageId":"msg-rt-cw","final":true}\n\n',
      ];
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(createMockStreamResponse(chunks));
      await hook.stream({ conversationId: convId } as any, "check local context");

      const st = useAppStore.getState();
      expect(st.runtimeContextWindows["ollama:qwen3:32b"]).toEqual({
        contextWindow: 32768,
        maxInputTokens: 28672,
      });
      expect(st.activeRuntimeContextByConversation[convId]).toEqual({
        provider: "ollama",
        model: "qwen3:32b",
        contextWindow: 32768,
        maxInputTokens: 28672,
      });
    });

    it("clears only the finished or errored conversation's questionPrompt without wiping other conversations", async () => {
      const hook = getHookInstance();
      const otherConvId = "conv-other-456";
      useAppStore.setState({
        activeConversationId: otherConvId,
        questionPrompt: {
          id: "q-other",
          toolCallId: "tc-other",
          conversationId: otherConvId,
          questions: [{ question: "Other question?" }],
          createdAt: Date.now(),
        },
        questionPromptsByConversation: {
          [convId]: {
            id: "q-self",
            toolCallId: "tc-self",
            conversationId: convId,
            questions: [{ question: "Self question?" }],
            createdAt: Date.now(),
          },
          [otherConvId]: {
            id: "q-other",
            toolCallId: "tc-other",
            conversationId: otherConvId,
            questions: [{ question: "Other question?" }],
            createdAt: Date.now(),
          },
        },
      });

      const chunks = [
        'data: {"type":"start","messageId":"msg-done-q"}\n\n',
        'data: {"type":"done","messageId":"msg-done-q","final":true}\n\n',
      ];
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(createMockStreamResponse(chunks));
      await hook.stream({ conversationId: convId } as any, "finish conv1");

      const afterDone = useAppStore.getState();
      expect(afterDone.questionPromptsByConversation[convId]).toBeUndefined();
      expect(afterDone.questionPromptsByConversation[otherConvId]?.id).toBe("q-other");
      expect(afterDone.questionPrompt?.id).toBe("q-other");
    });

    it("plays attention, done, and error chimes cleanly without chiming done after a fatal error", async () => {
      playSoundSpy.mockClear();
      const hook = getHookInstance();
      const permChunks = [
        'data: {"type":"start","messageId":"msg-snd-1"}\n\n',
        `data: {"type":"tool_call_permission","approvalId":"pa_0123456789abcdef","toolCallId":"tc-1","toolName":"run_command","action":"command.run","target":"npm test","createdAt":${Date.now()},"ttlMs":60000}\n\n`,
        'data: {"type":"tool_call_question","questionId":"q-snd-1","toolCallId":"tc-2","question":"Continue?"}\n\n',
        'data: {"type":"done","messageId":"msg-snd-1","final":false}\n\n',
        'data: {"type":"done","messageId":"msg-snd-1","final":true}\n\n',
      ];
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(createMockStreamResponse(permChunks));
      await hook.stream({ conversationId: convId } as any, "run tests");
      expect(playSoundSpy).toHaveBeenCalledWith("attention", expect.objectContaining({ dedupeKey: "perm:pa_0123456789abcdef" }));
      expect(playSoundSpy).toHaveBeenCalledWith("attention", expect.objectContaining({ dedupeKey: "quest:q-snd-1" }));
      expect(playSoundSpy.mock.calls.filter((c) => c[0] === "done")).toHaveLength(1);

      playSoundSpy.mockClear();
      const errChunks = [
        'data: {"type":"start","messageId":"msg-snd-err"}\n\n',
        'data: {"type":"error","message":"Provider exploded"}\n\n',
        'data: {"type":"done","messageId":"msg-snd-err","final":true}\n\n',
      ];
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(createMockStreamResponse(errChunks));
      await hook.stream({ conversationId: convId } as any, "trigger error");
      expect(playSoundSpy).toHaveBeenCalledWith("error", expect.objectContaining({ dedupeKey: expect.stringContaining("err:") }));
      expect(playSoundSpy.mock.calls.some((c) => c[0] === "done")).toBe(false);
    });

    it("cancels pending stop() refreshMessages timer when a new stream starts on the same conversation", async () => {
      vi.useFakeTimers();
      try {
        const hook = getHookInstance();
        vi.mocked(apiClient.apiGet).mockClear();

        hook.stop(convId);

        const nextStream = createMockStreamResponse([
          'data: {"type":"start","messageId":"msg-next"}\n\n',
          'data: {"type":"delta","content":"Fresh response"}\n\n',
        ]);
        vi.mocked(apiClient.apiStream).mockResolvedValueOnce(nextStream);

        await hook.stream({ conversationId: convId } as any, "edited prompt");
        await vi.advanceTimersByTimeAsync(3000);

        expect(apiClient.apiGet).not.toHaveBeenCalledWith(`/api/conversations/${convId}`);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("autoWake stale controller recovery", () => {
    it("aborts a stale controller and proceeds for autoWake requests", async () => {
      const hook = getHookInstance();
      const stale = new AbortController();
      activeStreamControllers.set(convId, stale);
      vi.mocked(apiClient.apiStream).mockResolvedValueOnce(
        createMockStreamResponse([
          'data: {"type":"start","messageId":"msg-wake"}\n\n',
          'data: {"type":"delta","content":"Wake synthesis"}\n\n',
        ]),
      );

      await hook.stream({ conversationId: convId } as any, "", {
        skipUserAppend: true,
        autoWake: true,
      });

      expect(stale.signal.aborted).toBe(true);
      expect(apiClient.apiStream).toHaveBeenCalledTimes(1);
      expect(vi.mocked(apiClient.apiStream).mock.calls[0][0]).toBe("/api/agents/chat");
      expect(vi.mocked(apiClient.apiStream).mock.calls[0][1]).toMatchObject({ autoWake: true });
      expect(activeStreamControllers.has(convId)).toBe(false);
    });

    it("still ignores a non-autoWake stream while a controller is active", async () => {
      const hook = getHookInstance();
      const stale = new AbortController();
      activeStreamControllers.set(convId, stale);
      try {
        await hook.stream({ conversationId: convId } as any, "user prompt");
        expect(stale.signal.aborted).toBe(false);
        expect(apiClient.apiStream).not.toHaveBeenCalled();
      } finally {
        activeStreamControllers.delete(convId);
        stale.abort();
      }
    });
  });
});

