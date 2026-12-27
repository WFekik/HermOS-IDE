import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { useAppStore, DEFAULT_SYSTEM_PROMPT, type LiveToolCall, type UIMessage } from "@/stores/app-store";
import { apiGet, apiPost, apiPatch, apiDelete, ApiRequestError } from "@/lib/api-client";
import { toast } from "sonner";
import {
  PERMISSION_APPROVAL_TTL_MS,
  SUBAGENT_PERMISSION_APPROVAL_TTL_MS,
} from "@/lib/permissions-core";
import type { ConversationDTO, MessageDTO } from "@/lib/types";

vi.mock("@/lib/api-client", () => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiPatch: vi.fn(),
  apiDelete: vi.fn(),
  ApiRequestError: class ApiRequestError extends Error {
    status?: number;
    code?: string;
    constructor(message: string, code?: string, status?: number) {
      super(message);
      this.name = "ApiRequestError";
      this.code = code;
      this.status = status;
    }
  },
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    dismiss: vi.fn(),
    custom: vi.fn(),
  }),
}));

const mockApiGet = vi.mocked(apiGet);
const mockApiPost = vi.mocked(apiPost);
const mockApiPatch = vi.mocked(apiPatch);
const mockApiDelete = vi.mocked(apiDelete);

describe("useAppStore Unit Test Suite", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Reset store state between tests
    useAppStore.setState({
      currentUser: null,
      authLoading: false,
      authChecked: true,
      conversations: [],
      activeConversationId: null,
      messages: [],
      messagesByConversation: {},
      streamingStateByConversation: {},
      activeTodosByConversation: {},
      thinkingExpanded: {},
      scrollPositions: {},
      isStreaming: false,
      streamingMessageId: null,
      streamError: null,
      composerDraft: "",
      composerDrafts: {},
      pendingConversations: [],
      composerMode: "agent",
      selectedProvider: "openai",
      selectedModel: "gpt-4o",
      openFiles: [],
      openFilesByProject: {},
      activeFileTab: null,
      activeFileTabByProject: {},
      splitEditorOpen: false,
      splitEditorFile: null,
      splitEditorActive: "left",
      workspaces: [],
      activeWorkspace: null,
      selectedProjectId: null,
      permissionPrompt: null,
      permissionPromptsByConversation: {},
      permissionPromptQueue: {},
      questionPrompt: null,
      questionPromptsByConversation: {},
      checkpoints: [],
      subagents: [],
      subagentsConversationId: null,
      rightPanelOpen: false,
      rightPanelTab: "files",
      sidebarCollapsed: true,
    });
  });

  describe("Store Creation & Initial State", () => {
    it("initializes with expected default values", () => {
      const state = useAppStore.getState();

      expect(state.currentUser).toBeNull();
      expect(state.conversations).toEqual([]);
      expect(state.activeConversationId).toBeNull();
      expect(state.messages).toEqual([]);
      expect(state.messagesByConversation).toEqual({});
      expect(state.openFiles).toEqual([]);
      expect(state.activeFileTab).toBeNull();
      expect(state.activeFileTabByProject).toEqual({});
      expect(state.splitEditorOpen).toBe(false);
      expect(state.splitEditorFile).toBeNull();
      expect(state.splitEditorActive).toBe("left");
      expect(state.permissionPrompt).toBeNull();
      expect(state.questionPrompt).toBeNull();
      expect(state.checkpoints).toEqual([]);
      expect(state.subagents).toEqual([]);
      expect(state.composerMode).toBe("agent");
      expect(state.isStreaming).toBe(false);
    });

    it("toggles sidebar and right panel state", () => {
      expect(useAppStore.getState().sidebarCollapsed).toBe(true);
      useAppStore.getState().toggleSidebar();
      expect(useAppStore.getState().sidebarCollapsed).toBe(false);

      useAppStore.getState().setRightPanelTab("git");
      expect(useAppStore.getState().rightPanelTab).toBe("git");
    });
  });

  describe("Workspace Switching & Tab Isolation (openFilesByProject / activeFileTabByProject)", () => {
    it("tracks open files and active tabs", () => {
      const store = useAppStore.getState();

      store.openFileTab("src/index.ts");
      expect(useAppStore.getState().openFiles).toEqual(["src/index.ts"]);
      expect(useAppStore.getState().activeFileTab).toBe("src/index.ts");

      store.openFileTab("src/app.tsx");
      expect(useAppStore.getState().openFiles).toEqual(["src/index.ts", "src/app.tsx"]);
      expect(useAppStore.getState().activeFileTab).toBe("src/app.tsx");

      store.setActiveFileTab("src/index.ts");
      expect(useAppStore.getState().activeFileTab).toBe("src/index.ts");

      // setActiveFileTab is a no-op for non-open file
      store.setActiveFileTab("src/non-existent.ts");
      expect(useAppStore.getState().activeFileTab).toBe("src/index.ts");
    });

    it("saves and restores open files and active tabs per project during workspace switching (openFilesByProject)", async () => {
      useAppStore.setState({
        workspaces: [
          { id: "ws-1", name: "Project Alpha", isActive: true },
          { id: "ws-2", name: "Project Beta", isActive: false },
        ],
        activeWorkspace: { id: "ws-1", name: "Project Alpha", isActive: true },
        selectedProjectId: "ws-1",
        openFiles: ["src/alpha.ts"],
        activeFileTab: "src/alpha.ts",
        openFilesByProject: { "ws-1": ["src/alpha.ts"] },
        activeFileTabByProject: { "ws-1": "src/alpha.ts" },
      });

      mockApiPost.mockResolvedValueOnce({
        workspace: { id: "ws-2", name: "Project Beta", isActive: true },
      });
      mockApiGet.mockResolvedValueOnce({ conversations: [] });

      // Switch to ws-2
      const switched = await useAppStore.getState().switchWorkspace("ws-2", undefined, { skipAutoSelectConversation: true });
      expect(switched).toBe(true);

      const stateAfterSwitch = useAppStore.getState();
      expect(stateAfterSwitch.selectedProjectId).toBe("ws-2");
      // Previous state for ws-1 should be saved in ByProject maps
      expect(stateAfterSwitch.openFilesByProject["ws-1"]).toEqual(["src/alpha.ts"]);
      expect(stateAfterSwitch.activeFileTabByProject["ws-1"]).toBe("src/alpha.ts");
      // Target ws-2 starts with empty openFiles
      expect(stateAfterSwitch.openFiles).toEqual([]);
      expect(stateAfterSwitch.activeFileTab).toBeNull();

      // Now open and set active tab in ws-2
      useAppStore.getState().openFileTab("src/beta.ts");
      expect(useAppStore.getState().openFiles).toEqual(["src/beta.ts"]);
      expect(useAppStore.getState().activeFileTab).toBe("src/beta.ts");

      // Switch back to ws-1
      mockApiPost.mockResolvedValueOnce({
        workspace: { id: "ws-1", name: "Project Alpha", isActive: true },
      });
      mockApiGet.mockResolvedValueOnce({ conversations: [] });

      await useAppStore.getState().switchWorkspace("ws-1", undefined, { skipAutoSelectConversation: true });

      const stateBack = useAppStore.getState();
      expect(stateBack.selectedProjectId).toBe("ws-1");
      // State for ws-2 should be recorded
      expect(stateBack.openFilesByProject["ws-2"]).toEqual(["src/beta.ts"]);
      expect(stateBack.activeFileTabByProject["ws-2"]).toBe("src/beta.ts");
      // Saved state for ws-1 should be restored
      expect(stateBack.openFiles).toEqual(["src/alpha.ts"]);
      expect(stateBack.activeFileTab).toBe("src/alpha.ts");
    });

    it("cleans up activeFileTabByProject when a workspace is deleted", async () => {
      useAppStore.setState({
        activeFileTabByProject: {
          "ws-1": "src/file1.ts",
          "ws-2": "src/file2.ts",
        },
      });

      mockApiPost.mockResolvedValueOnce({ ok: true });
      await useAppStore.getState().deleteWorkspace("ws-2");

      expect(useAppStore.getState().activeFileTabByProject["ws-2"]).toBeUndefined();
      expect(useAppStore.getState().activeFileTabByProject["ws-1"]).toBe("src/file1.ts");
    });

    it("resets all open files and tabs on closeAllFileTabs", () => {
      useAppStore.setState({
        openFiles: ["src/a.ts", "src/b.ts"],
        activeFileTab: "src/a.ts",
        activeFileTabByProject: { "ws-1": "src/a.ts" },
        splitEditorOpen: true,
        splitEditorFile: "src/b.ts",
      });

      useAppStore.getState().closeAllFileTabs();

      const state = useAppStore.getState();
      expect(state.openFiles).toEqual([]);
      expect(state.activeFileTab).toBeNull();
      expect(state.activeFileTabByProject).toEqual({});
      expect(state.splitEditorOpen).toBe(false);
      expect(state.splitEditorFile).toBeNull();
      expect(state.splitEditorActive).toBe("left");
    });
  });

  describe("Conversation Creation, Selection, and Deletion State Cleanup", () => {
    it("creates a conversation lazily (pending) without writing to the DB", async () => {
      useAppStore.setState({ composerDraft: "Draft text", composerDrafts: {} });

      const created = await useAppStore.getState().createConversation({
        title: "Test Conversation",
      });

      // No API call — the conversation is a client-side placeholder until send.
      expect(mockApiPost).not.toHaveBeenCalled();
      expect(created).not.toBeNull();
      expect(created!.id.startsWith("pending-")).toBe(true);
      expect(useAppStore.getState().conversations).toHaveLength(0);
      expect(useAppStore.getState().pendingConversations).toHaveLength(1);
      expect(useAppStore.getState().activeConversationId).toBe(created!.id);
      // Explicit titles start with a cleared draft.
      expect(useAppStore.getState().composerDraft).toBe("");
    });

    it("reuses an existing pending conversation instead of creating another", async () => {
      const first = await useAppStore.getState().createConversation();
      const second = await useAppStore.getState().createConversation();

      expect(second!.id).toBe(first!.id);
      expect(useAppStore.getState().pendingConversations).toHaveLength(1);
      expect(mockApiPost).not.toHaveBeenCalled();
    });

    it("materializes a pending conversation into a real DB row on first send", async () => {
      const pending = await useAppStore.getState().createConversation();
      const pendingId = pending!.id;

      const realConv: ConversationDTO = {
        id: "conv-real-1",
        title: "New conversation",
        provider: "openai",
        model: "gpt-4o",
        mode: "agent",
        pinned: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      mockApiPost.mockResolvedValueOnce({ conversation: realConv });

      const realId = await useAppStore.getState().ensureRealConversation(pendingId);

      expect(realId).toBe("conv-real-1");
      expect(mockApiPost).toHaveBeenCalledWith("/api/conversations", expect.any(Object));
      const state = useAppStore.getState();
      expect(state.pendingConversations).toHaveLength(0);
      expect(state.conversations.map((c) => c.id)).toContain("conv-real-1");
      expect(state.activeConversationId).toBe("conv-real-1");
    });

    it("preserves an unsent draft when navigating away and returns it via New conversation", async () => {
      mockApiGet.mockResolvedValue({ messages: [], checkpoints: [], subagents: [], pending: [] });

      // 1. Fresh state — type a message without sending.
      useAppStore.setState({ activeConversationId: null, composerDrafts: {} });
      useAppStore.getState().setComposerDraft("hello world");

      // 2. Navigate to an existing conversation.
      const convB: ConversationDTO = {
        id: "conv-B",
        title: "B",
        provider: "openai",
        model: "gpt-4o",
        mode: "agent",
        pinned: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      useAppStore.setState({ conversations: [convB] });
      await useAppStore.getState().selectConversation("conv-B");
      expect(useAppStore.getState().composerDraft).toBe("");

      // 3. Click "New conversation" — lands back on the pending chat.
      const pending = await useAppStore.getState().createConversation();

      // 4. The unsent text is restored.
      expect(useAppStore.getState().composerDraft).toBe("hello world");
      expect(pending!.id.startsWith("pending-")).toBe(true);

      // 5. A second click reuses the same pending conversation.
      const again = await useAppStore.getState().createConversation();
      expect(again!.id).toBe(pending!.id);
    });

    it("restores per-conversation drafts when switching between conversations", async () => {
      mockApiGet.mockResolvedValue({ messages: [], checkpoints: [], subagents: [], pending: [] });

      const convA: ConversationDTO = {
        id: "conv-A",
        title: "A",
        provider: "openai",
        model: "gpt-4o",
        mode: "agent",
        pinned: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const convB: ConversationDTO = {
        id: "conv-B",
        title: "B",
        provider: "openai",
        model: "gpt-4o",
        mode: "agent",
        pinned: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      useAppStore.setState({
        conversations: [convA, convB],
        activeConversationId: "conv-A",
        messagesByConversation: { "conv-A": [], "conv-B": [] },
      });

      useAppStore.getState().setComposerDraft("draft for A");
      await useAppStore.getState().selectConversation("conv-B");
      expect(useAppStore.getState().composerDraft).toBe("");

      useAppStore.getState().setComposerDraft("draft for B");
      await useAppStore.getState().selectConversation("conv-A");
      expect(useAppStore.getState().composerDraft).toBe("draft for A");

      await useAppStore.getState().selectConversation("conv-B");
      expect(useAppStore.getState().composerDraft).toBe("draft for B");
    });

    it("caches previous messages and resets transient state on selectConversation", async () => {
      const convA: ConversationDTO = {
        id: "conv-A",
        title: "A",
        provider: "openai",
        model: "gpt-4o",
        mode: "agent",
        pinned: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const convB: ConversationDTO = {
        id: "conv-B",
        title: "B",
        provider: "anthropic",
        model: "claude-3-5-sonnet",
        mode: "architect",
        pinned: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const msgA: MessageDTO = {
        id: "msg-1",
        role: "user",
        content: "Hello from A",
        createdAt: new Date().toISOString(),
      };
      const msgB: MessageDTO = {
        id: "msg-2",
        role: "user",
        content: "Hello from B",
        createdAt: new Date().toISOString(),
      };

      useAppStore.setState({
        conversations: [convA, convB],
        activeConversationId: "conv-A",
        messages: [msgA],
        messagesByConversation: { "conv-A": [msgA], "conv-B": [msgB] },
        streamingStateByConversation: { "conv-A": { isStreaming: false, streamingMessageId: null } },
        preTurnCheckpointId: "cp-old",
        activeSubagentId: "sub-1",
        editingMessageId: "msg-edit",
      });

      mockApiGet.mockResolvedValue({ messages: [msgB], checkpoints: [], subagents: [], pending: [] });

      await useAppStore.getState().selectConversation("conv-B");

      const state = useAppStore.getState();
      expect(state.activeConversationId).toBe("conv-B");
      // Previous conv messages cached
      expect(state.messagesByConversation["conv-A"]).toEqual([msgA]);
      // Transient conversation-scoped state reset
      expect(state.preTurnCheckpointId).toBeNull();
      expect(state.activeSubagentId).toBeNull();
      expect(state.editingMessageId).toBeNull();
      // Switched to conv-B messages
      expect(state.messages).toEqual([msgB]);
      // Mode and provider synced from active conversation
      expect(state.selectedProvider).toBe("anthropic");
      expect(state.selectedModel).toBe("claude-3-5-sonnet");
      expect(state.composerMode).toBe("architect");
    });

    it("cleans up conversation state on deleteConversation", async () => {
      const conv: ConversationDTO = {
        id: "conv-to-delete",
        title: "Delete me",
        provider: "openai",
        model: "gpt-4o",
        mode: "agent",
        pinned: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      useAppStore.setState({
        conversations: [conv],
        activeConversationId: "conv-to-delete",
        messages: [{ id: "m1", role: "user", content: "hi", createdAt: "" }],
        messagesByConversation: { "conv-to-delete": [{ id: "m1", role: "user", content: "hi", createdAt: "" }] },
        streamingStateByConversation: { "conv-to-delete": { isStreaming: true, streamingMessageId: "m1" } },
        activeTodosByConversation: { "conv-to-delete": [] },
        thinkingExpanded: { "conv-to-delete": true },
        scrollPositions: { "conv-to-delete": 150 },
      });

      mockApiDelete.mockResolvedValueOnce({ ok: true });

      await useAppStore.getState().deleteConversation("conv-to-delete");

      const state = useAppStore.getState();
      expect(state.conversations).toEqual([]);
      expect(state.activeConversationId).toBeNull();
      expect(state.messages).toEqual([]);
      expect(state.messagesByConversation["conv-to-delete"]).toBeUndefined();
      expect(state.streamingStateByConversation["conv-to-delete"]).toBeUndefined();
      expect(state.activeTodosByConversation["conv-to-delete"]).toBeUndefined();
      expect(state.thinkingExpanded["conv-to-delete"]).toBeUndefined();
      expect(state.scrollPositions["conv-to-delete"]).toBeUndefined();
    });

    it("manages question prompts resolution and recovery", async () => {
      const store = useAppStore.getState();

      store.setQuestionPrompt({
        id: "q-1",
        toolCallId: "call-1",
        conversationId: "conv-1",
        questions: [{ question: "Deploy to prod?", options: ["Yes", "No"], isMultiSelect: false }],
        question: "Deploy to prod?",
        options: ["Yes", "No"],
        isMultiSelect: false,
        createdAt: Date.now(),
      });

      expect(useAppStore.getState().questionPrompt?.id).toBe("q-1");

      mockApiPost.mockResolvedValueOnce({ ok: true });
      await useAppStore.getState().resolveQuestionPrompt("q-1", { answers: [{ text: "Yes" }] });

      expect(mockApiPost).toHaveBeenCalledWith("/api/agents/questions/pending", {
        id: "q-1",
        answers: [{ text: "Yes" }],
      });
      expect(useAppStore.getState().questionPrompt).toBeNull();

      // Question recovery for target conversation
      mockApiGet.mockResolvedValueOnce({
        pending: [
          {
            id: "q-2",
            toolCallId: "call-2",
            conversationId: "conv-target",
            questions: [{ question: "Pick framework", options: ["React", "Vue"] }],
            createdAt: new Date().toISOString(),
          },
        ],
      });

      await useAppStore.getState().recoverQuestionPrompt("conv-target");
      expect(useAppStore.getState().questionPrompt?.id).toBe("q-2");
      expect(useAppStore.getState().questionPrompt?.conversationId).toBe("conv-target");
    });

    it("preserves question prompt and returns false on transient submit error, then resolves cleanly on retry", async () => {
      useAppStore.setState({ activeConversationId: "conv-1" });
      useAppStore.getState().setQuestionPrompt({
        id: "q-err",
        toolCallId: "call-err",
        conversationId: "conv-1",
        questions: [{ question: "Proceed?", options: ["Yes", "No"] }],
        createdAt: Date.now(),
      });

      mockApiPost.mockRejectedValueOnce(new ApiRequestError("Server busy", "INTERNAL", 500));
      const okFirst = await useAppStore.getState().resolveQuestionPrompt("q-err", { answers: [{ selectedOptions: ["Yes"] }] });

      expect(okFirst).toBe(false);
      expect(toast.error).toHaveBeenCalled();
      expect(useAppStore.getState().questionPrompt?.id).toBe("q-err");
      expect(useAppStore.getState().questionPromptsByConversation["conv-1"]?.id).toBe("q-err");

      mockApiPost.mockResolvedValueOnce({ ok: true });
      const okRetry = await useAppStore.getState().resolveQuestionPrompt("q-err", { answers: [{ selectedOptions: ["Yes"] }] });

      expect(okRetry).toBe(true);
      expect(useAppStore.getState().questionPrompt).toBeNull();
      expect(useAppStore.getState().questionPromptsByConversation["conv-1"]).toBeUndefined();
    });

    it("prevents stale recoverQuestionPrompt from resurrecting an already-answered prompt and supports multi-conversation recovery", async () => {
      // Conversation 1 already has an active prompt, and user resolves it while recovery for conv-1 is in flight
      useAppStore.setState({ activeConversationId: "conv-1" });
      useAppStore.getState().setQuestionPrompt({
        id: "q-race",
        toolCallId: "call-race",
        conversationId: "conv-1",
        questions: [{ question: "Race check?", options: ["A", "B"] }],
        createdAt: Date.now(),
      });

      let resolveGet!: (val: { pending: Array<Record<string, unknown>> }) => void;
      mockApiGet.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveGet = res;
          }),
      );

      // Simulate recovery starting when conv-1 was temporarily cleared or before resolve settles
      useAppStore.getState().setQuestionPrompt(null, "conv-1");
      const recoverPromise = useAppStore.getState().recoverQuestionPrompt("conv-1");

      // Re-set and resolve while GET is still in flight
      useAppStore.getState().setQuestionPrompt({
        id: "q-race",
        toolCallId: "call-race",
        conversationId: "conv-1",
        questions: [{ question: "Race check?", options: ["A", "B"] }],
        createdAt: Date.now(),
      });
      mockApiPost.mockResolvedValueOnce({ ok: true });
      await useAppStore.getState().resolveQuestionPrompt("q-race", { answers: [{ selectedOptions: ["A"] }] });

      // Stale GET returns the already-answered question — must NOT resurrect it
      resolveGet({
        pending: [
          {
            id: "q-race",
            toolCallId: "call-race",
            conversationId: "conv-1",
            questions: [{ question: "Race check?", options: ["A", "B"] }],
            createdAt: Date.now(),
          },
        ],
      });
      await recoverPromise;

      expect(useAppStore.getState().questionPromptsByConversation["conv-1"]).toBeUndefined();
      expect(useAppStore.getState().questionPrompt).toBeNull();

      // Multi-conversation: active prompt in conv-1 must NOT block recovering conv-2
      useAppStore.getState().setQuestionPrompt({
        id: "q-c1",
        toolCallId: "call-c1",
        conversationId: "conv-1",
        questions: [{ question: "Q1?", options: ["Yes"] }],
        createdAt: Date.now(),
      });
      mockApiGet.mockResolvedValueOnce({
        pending: [
          {
            id: "q-c2",
            toolCallId: "call-c2",
            conversationId: "conv-2",
            questions: [{ question: "Q2?", options: ["No"] }],
            createdAt: Date.now(),
          },
        ],
      });

      await useAppStore.getState().recoverQuestionPrompt("conv-2");
      expect(useAppStore.getState().questionPromptsByConversation["conv-2"]?.id).toBe("q-c2");
      expect(useAppStore.getState().questionPrompt?.id).toBe("q-c1");
    });

    it("coalesces concurrent resolveQuestionPrompt calls and clears legacy questionPrompt when selecting a pending conversation", async () => {
      useAppStore.setState({
        activeConversationId: "conv-1",
        pendingConversations: [
          {
            id: "pending-new",
            title: "New conversation",
            provider: "openai",
            model: "gpt-4o",
            mode: "agent",
            pinned: false,
            workspaceId: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      });
      useAppStore.getState().setQuestionPrompt({
        id: "q-coal",
        toolCallId: "call-coal",
        conversationId: "conv-1",
        questions: [{ question: "Proceed?", options: ["Yes", "No"] }],
        createdAt: Date.now(),
      });

      // Selecting a pending conversation clears legacy questionPrompt without dropping conv-1's prompt
      await useAppStore.getState().selectConversation("pending-new");
      expect(useAppStore.getState().questionPrompt).toBeNull();
      expect(useAppStore.getState().questionPromptsByConversation["conv-1"]?.id).toBe("q-coal");

      // Switch back and test concurrent resolution coalescing
      await useAppStore.getState().selectConversation("conv-1");
      let resolvePost!: (val: { ok: boolean }) => void;
      mockApiPost.mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolvePost = res;
          }),
      );

      const p1 = useAppStore.getState().resolveQuestionPrompt("q-coal", { answers: [{ selectedOptions: ["Yes"] }] });
      const p2 = useAppStore.getState().resolveQuestionPrompt("q-coal", { answers: [{ selectedOptions: ["Yes"] }] });
      expect(mockApiPost).toHaveBeenCalledTimes(1);

      resolvePost({ ok: true });
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toBe(true);
      expect(r2).toBe(true);
      expect(useAppStore.getState().questionPrompt).toBeNull();
      expect(useAppStore.getState().questionPromptsByConversation["conv-1"]).toBeUndefined();
    });

    it("manages checkpoints and subagents lifecycle", async () => {
      // Checkpoints refresh
      mockApiGet.mockResolvedValueOnce({
        checkpoints: [
          { id: "cp-1", conversationId: "conv-1", label: "Initial", createdAt: "2026-08-16T10:00:00Z" },
          { id: "cp-2", conversationId: "conv-1", label: "After Edit", createdAt: "2026-08-16T10:05:00Z" },
        ],
      });

      await useAppStore.getState().refreshCheckpoints("conv-1");
      expect(useAppStore.getState().checkpoints).toHaveLength(2);
      expect(useAppStore.getState().checkpoints[0].id).toBe("cp-2");
      expect(useAppStore.getState().preTurnCheckpointId).toBe("cp-2");

      // Subagents refresh
      mockApiGet.mockResolvedValueOnce({
        subagents: [
          { id: "sub-1", conversationId: "conv-1", name: "Tester", task: "Run tests", status: "idle", createdAt: "2026-08-16T10:00:00Z" },
        ],
      });

      await useAppStore.getState().refreshSubagents("conv-1");
      expect(useAppStore.getState().subagents).toHaveLength(1);
      expect(useAppStore.getState().subagents[0].id).toBe("sub-1");

      // Delete subagent optimistically
      mockApiDelete.mockResolvedValueOnce({ ok: true });
      await useAppStore.getState().deleteSubagent("sub-1");
      expect(useAppStore.getState().subagents).toEqual([]);
    });
  });

  describe("Split Editor Tab LRU Eviction Safety", () => {
    it("evicts the oldest non-active tab when opening tabs beyond MAX_OPEN_TABS (10)", () => {
      const store = useAppStore.getState();

      // Open 10 tabs
      for (let i = 1; i <= 10; i++) {
        store.openFileTab(`file${i}.ts`);
      }

      expect(useAppStore.getState().openFiles).toHaveLength(10);
      expect(useAppStore.getState().activeFileTab).toBe("file10.ts");

      // Set active tab to file5.ts
      store.setActiveFileTab("file5.ts");
      expect(useAppStore.getState().activeFileTab).toBe("file5.ts");

      // Open 11th tab — should evict file1.ts (oldest non-active) and retain file5.ts
      store.openFileTab("file11.ts");

      const openFiles = useAppStore.getState().openFiles;
      expect(openFiles).toHaveLength(10);
      expect(openFiles).not.toContain("file1.ts");
      expect(openFiles).toContain("file5.ts");
      expect(openFiles).toContain("file11.ts");
      expect(useAppStore.getState().activeFileTab).toBe("file11.ts");
    });

    it("protects both active tab and split editor tab from LRU eviction", () => {
      const store = useAppStore.getState();

      // Open 10 tabs
      for (let i = 1; i <= 10; i++) {
        store.openFileTab(`file${i}.ts`);
      }

      // Active tab is file2.ts
      store.setActiveFileTab("file2.ts");
      // Set split editor file to file1.ts
      store.setSplitEditorOpen(true);
      store.setSplitEditorFile("file1.ts");

      expect(useAppStore.getState().activeFileTab).toBe("file2.ts");
      expect(useAppStore.getState().splitEditorFile).toBe("file1.ts");

      // Open new split editor file file99.ts when tabs are full
      // Eviction victim should be file3.ts (first non-active, non-split), protecting file1 and file2
      store.setSplitEditorFile("file99.ts");

      const openFiles = useAppStore.getState().openFiles;
      expect(openFiles).toHaveLength(10);
      expect(openFiles).toContain("file1.ts");
      expect(openFiles).toContain("file2.ts");
      expect(openFiles).toContain("file99.ts");
      expect(openFiles).not.toContain("file3.ts");
      expect(useAppStore.getState().splitEditorFile).toBe("file99.ts");
    });

    it("closes split editor when split editor file tab is closed", () => {
      const store = useAppStore.getState();

      store.openFileTab("src/main.ts");
      store.openFileTab("src/split.ts");
      store.setSplitEditorOpen(true);
      store.setSplitEditorFile("src/split.ts");
      store.setActiveFileTab("src/main.ts");

      expect(useAppStore.getState().splitEditorOpen).toBe(true);
      expect(useAppStore.getState().splitEditorFile).toBe("src/split.ts");

      // Close the split file tab
      store.closeFileTab("src/split.ts");

      const state = useAppStore.getState();
      expect(state.openFiles).toEqual(["src/main.ts"]);
      expect(state.activeFileTab).toBe("src/main.ts");
      expect(state.splitEditorOpen).toBe(false);
      expect(state.splitEditorFile).toBeNull();
      expect(state.splitEditorActive).toBe("left");
    });

    it("clamps active tab to adjacent when active tab is closed", () => {
      const store = useAppStore.getState();

      store.openFileTab("src/a.ts");
      store.openFileTab("src/b.ts");
      store.openFileTab("src/c.ts");
      store.setActiveFileTab("src/b.ts");

      store.closeFileTab("src/b.ts");

      const state = useAppStore.getState();
      expect(state.openFiles).toEqual(["src/a.ts", "src/c.ts"]);
      // Clamped to adjacent tab at index 1 -> src/c.ts
      expect(state.activeFileTab).toBe("src/c.ts");
    });
  });

  describe("Permission Prompt Resolution Targeting Prompt conversationId", () => {
    it("resolves permission prompt with allow-once", async () => {
      useAppStore.setState({
        permissionPrompt: {
          id: "perm-1",
          action: "run_command",
          target: "npm run test",
          toolCallId: "call-1",
          createdAt: Date.now(),
        },
      });

      mockApiPost.mockResolvedValueOnce({ ok: true });

      await useAppStore.getState().resolvePermissionPrompt("perm-1", "allow-once");

      expect(mockApiPost).toHaveBeenCalledWith("/api/permissions/pending", {
        id: "perm-1",
        decision: "allow",
      });
      expect(useAppStore.getState().permissionPrompt).toBeNull();
    });

    it("resolves permission prompt with always-allow", async () => {
      useAppStore.setState({
        permissionPrompt: {
          id: "perm-2",
          action: "write_file",
          target: "src/app.ts",
          createdAt: Date.now(),
        },
      });

      mockApiPost.mockResolvedValueOnce({ ok: true });

      await useAppStore.getState().resolvePermissionPrompt("perm-2", "always-allow");

      expect(mockApiPost).toHaveBeenCalledWith("/api/permissions/pending", {
        id: "perm-2",
        decision: "always_allow",
      });
      expect(useAppStore.getState().permissionPrompt).toBeNull();
    });

    it("resolves permission prompt with deny and updates live tool call error optimistically", async () => {
      const initialMessage: MessageDTO = {
        id: "msg-1",
        role: "assistant",
        content: "Running tool...",
        createdAt: new Date().toISOString(),
      };

      useAppStore.setState({
        activeConversationId: "conv-1",
        messages: [
          {
            ...initialMessage,
            liveToolCalls: [
              {
                id: "tool-call-deny-1",
                name: "run_command",
                args: "{}",
                status: "running",
              },
            ],
          },
        ],
        messagesByConversation: {
          "conv-1": [
            {
              ...initialMessage,
              liveToolCalls: [
                {
                  id: "tool-call-deny-1",
                  name: "run_command",
                  args: "{}",
                  status: "running",
                },
              ],
            },
          ],
        },
        permissionPrompt: {
          id: "perm-deny",
          action: "run_command",
          target: "rm -rf /",
          toolCallId: "tool-call-deny-1",
          createdAt: Date.now(),
        },
      });

      mockApiPost.mockResolvedValueOnce({ ok: true });

      await useAppStore.getState().resolvePermissionPrompt("perm-deny", "deny");

      expect(mockApiPost).toHaveBeenCalledWith("/api/permissions/pending", {
        id: "perm-deny",
        decision: "deny",
      });
      expect(useAppStore.getState().permissionPrompt).toBeNull();

      // Tool call in active conversation should be updated to error
      const activeMsgs = useAppStore.getState().messages;
      const toolCall = activeMsgs[0]?.liveToolCalls?.[0];
      expect(toolCall?.status).toBe("error");
      expect(toolCall?.result).toEqual({ error: "Permission denied by user." });
    });

    it("submits only one POST when a double-click resolves the same prompt twice", async () => {
      useAppStore.setState({
        permissionPrompt: {
          id: "perm-dup",
          action: "run_command",
          target: "npm test",
          createdAt: Date.now(),
        },
      });

      let resolvePost: ((value: unknown) => void) | undefined;
      mockApiPost.mockImplementationOnce(
        () => new Promise((resolve) => { resolvePost = resolve; }),
      );

      const store = useAppStore.getState();
      const first = store.resolvePermissionPrompt("perm-dup", "allow-once");
      const second = store.resolvePermissionPrompt("perm-dup", "allow-once");
      resolvePost?.({ ok: true });
      await Promise.all([first, second]);

      expect(mockApiPost).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().permissionPrompt).toBeNull();
    });

    it("keeps the prompt when the server rejects the decision with a non-404 error", async () => {
      useAppStore.setState({
        permissionPrompt: {
          id: "perm-retry",
          action: "run_command",
          target: "npm test",
          createdAt: Date.now(),
        },
      });

      mockApiPost.mockRejectedValueOnce(
        new (class extends Error {
          status = 500;
        })("boom"),
      );

      await useAppStore.getState().resolvePermissionPrompt("perm-retry", "allow-once");

      expect(useAppStore.getState().permissionPrompt?.id).toBe("perm-retry");
    });

    it("reports a failed decision with the active language", async () => {
      const { loadLocale } = await import("@/lib/i18n");
      await loadLocale("de");
      useAppStore.setState({
        language: "de",
        permissionPrompt: {
          id: "perm-i18n",
          action: "run_command",
          target: "npm test",
          createdAt: Date.now(),
        },
      });

      mockApiPost.mockRejectedValueOnce(
        new (class extends Error {
          status = 500;
        })("boom"),
      );

      await useAppStore.getState().resolvePermissionPrompt("perm-i18n", "allow-once");

      expect(vi.mocked(toast.error)).toHaveBeenCalledWith(
        "Berechtigungsentscheidung konnte nicht gesendet werden. Bitte erneut versuchen.",
      );
    });

    it("recovers permission prompt targeting specific conversationId", async () => {
      mockApiGet.mockResolvedValueOnce({
        pending: [
          {
            id: "pa_1111111111111111",
            action: "read_file",
            target: "other.txt",
            conversationId: "conv-other",
            createdAt: Date.now(),
          },
          {
            id: "pa_2222222222222222",
            action: "run_command",
            target: "git status",
            toolCallId: "tc-target",
            conversationId: "conv-target",
            createdAt: Date.now(),
          },
        ],
      });

      await useAppStore.getState().recoverPermissionPrompt("conv-target");

      const prompt = useAppStore.getState().permissionPrompt;
      expect(prompt).not.toBeNull();
      expect(prompt?.id).toBe("pa_2222222222222222");
      expect(prompt?.target).toBe("git status");
      expect(prompt?.toolCallId).toBe("tc-target");

      mockApiPost.mockResolvedValueOnce({ ok: true });
      await useAppStore.getState().resolvePermissionPrompt("pa_2222222222222222", "allow-once");

      expect(useAppStore.getState().permissionPrompt).toBeNull();
    });

    it("recovers all pending prompts for the conversation into a queue", async () => {
      mockApiGet.mockResolvedValueOnce({
        pending: [
          {
            id: "pa_3333333333333333",
            action: "write_file",
            target: "b.ts",
            conversationId: "conv-target",
            createdAt: Date.now(),
          },
          {
            id: "pa_4444444444444444",
            action: "read_file",
            target: "a.ts",
            conversationId: "conv-target",
            createdAt: Date.now() - 1000,
          },
        ],
      });

      await useAppStore.getState().recoverPermissionPrompt("conv-target");

      const state = useAppStore.getState();
      expect(state.permissionPromptsByConversation["conv-target"]?.id).toBe("pa_4444444444444444");
      expect(state.permissionPromptQueue["conv-target"]?.map((p) => p.id)).toEqual([
        "pa_3333333333333333",
      ]);
    });

    it("does not overwrite an existing conversation prompt during recovery", async () => {
      useAppStore.setState({
        permissionPromptsByConversation: {
          "conv-target": {
            id: "perm-existing",
            conversationId: "conv-target",
            action: "existing_action",
            target: "existing_target",
            createdAt: Date.now(),
          },
        },
      });

      await useAppStore.getState().recoverPermissionPrompt("conv-target");

      // Should remain untouched without calling API
      expect(mockApiGet).not.toHaveBeenCalled();
      expect(
        useAppStore.getState().permissionPromptsByConversation["conv-target"]?.id,
      ).toBe("perm-existing");
    });

    it("recovers a conversation prompt even while another conversation has one", async () => {
      useAppStore.setState({
        activeConversationId: "conv-other",
        permissionPrompt: {
          id: "pa_1111111111111111",
          conversationId: "conv-other",
          action: "write_file",
          target: "other.ts",
          createdAt: Date.now(),
        },
        permissionPromptsByConversation: {
          "conv-other": {
            id: "pa_1111111111111111",
            conversationId: "conv-other",
            action: "write_file",
            target: "other.ts",
            createdAt: Date.now(),
          },
        },
      });

      mockApiGet.mockResolvedValueOnce({
        pending: [
          {
            id: "pa_2222222222222222",
            action: "run_command",
            target: "git status",
            conversationId: "conv-target",
            createdAt: Date.now(),
          },
        ],
      });

      await useAppStore.getState().recoverPermissionPrompt("conv-target");

      expect(
        useAppStore.getState().permissionPromptsByConversation["conv-target"]?.id,
      ).toBe("pa_2222222222222222");
      // The other conversation's displayed prompt stays untouched.
      expect(useAppStore.getState().permissionPrompt?.id).toBe("pa_1111111111111111");
    });
  });

  describe("Workspace Open Files Scoping (openFilesByProject)", () => {
    it("saves and restores openFiles and activeFileTab per project on switchWorkspace", async () => {
      mockApiPost.mockResolvedValueOnce({
        workspace: { id: "ws-2", name: "Project 2", isActive: true },
      });

      useAppStore.setState({
        workspaces: [
          { id: "ws-1", name: "Project 1", isActive: true, rootDir: "/p1" },
          { id: "ws-2", name: "Project 2", isActive: false, rootDir: "/p2" },
        ],
        selectedProjectId: "ws-1",
        openFiles: ["/p1/a.ts", "/p1/b.ts"],
        activeFileTab: "/p1/b.ts",
        openFilesByProject: {},
        activeFileTabByProject: {},
        conversations: [{ id: "c-2", workspaceId: "ws-2", title: "C2", mode: "agent" } as any],
      });

      const success = await useAppStore.getState().switchWorkspace("ws-2", "Project 2");
      expect(success).toBe(true);

      const state = useAppStore.getState();
      expect(state.selectedProjectId).toBe("ws-2");
      // ws-1 files saved
      expect(state.openFilesByProject["ws-1"]).toEqual(["/p1/a.ts", "/p1/b.ts"]);
      expect(state.activeFileTabByProject["ws-1"]).toBe("/p1/b.ts");
      // ws-2 had no open files previously
      expect(state.openFiles).toEqual([]);
      expect(state.activeFileTab).toBeNull();

      // Now open files in ws-2
      useAppStore.setState({
        openFiles: ["/p2/main.ts"],
        activeFileTab: "/p2/main.ts",
      });

      // Switch back to ws-1
      mockApiPost.mockResolvedValueOnce({
        workspace: { id: "ws-1", name: "Project 1", isActive: true },
      });
      await useAppStore.getState().switchWorkspace("ws-1", "Project 1");

      const state2 = useAppStore.getState();
      expect(state2.selectedProjectId).toBe("ws-1");
      expect(state2.openFiles).toEqual(["/p1/a.ts", "/p1/b.ts"]);
      expect(state2.activeFileTab).toBe("/p1/b.ts");
      expect(state2.openFilesByProject["ws-2"]).toEqual(["/p2/main.ts"]);
    });

    it("cleans up openFilesByProject on deleteWorkspace", async () => {
      mockApiPost.mockResolvedValueOnce({ ok: true });
      useAppStore.setState({
        workspaces: [
          { id: "ws-1", name: "Project 1", isActive: true, rootDir: "/p1" },
          { id: "ws-2", name: "Project 2", isActive: false, rootDir: "/p2" },
        ],
        openFilesByProject: { "ws-1": ["a.ts"], "ws-2": ["b.ts"] },
        activeFileTabByProject: { "ws-1": "a.ts", "ws-2": "b.ts" },
      });

      await useAppStore.getState().deleteWorkspace("ws-2");
      const state = useAppStore.getState();
      expect(state.openFilesByProject["ws-2"]).toBeUndefined();
      expect(state.activeFileTabByProject["ws-2"]).toBeUndefined();
    });
  });

  describe("Scoped Permission Prompt Resolution", () => {
    it("updates target conversation messages without mutating active conversation when resolving background prompt", async () => {
      mockApiPost.mockResolvedValueOnce({ ok: true });

      const activeMsgs: MessageDTO[] = [
        {
          id: "m-active",
          role: "assistant",
          content: "Active",
          createdAt: new Date().toISOString(),
        },
      ];
      const bgMsgs: UIMessage[] = [
        {
          id: "m-bg",
          role: "assistant",
          content: "BG",
          createdAt: new Date().toISOString(),
          liveToolCalls: [
            {
              id: "tc-123",
              name: "file_write",
              args: "{}",
              status: "running",
            },
          ],
        },
      ];

      useAppStore.setState({
        activeConversationId: "conv-active",
        messages: activeMsgs,
        messagesByConversation: {
          "conv-active": activeMsgs,
          "conv-bg": bgMsgs,
        },
        permissionPrompt: {
          id: "perm-bg-1",
          conversationId: "conv-bg",
          action: "file.write",
          target: "src/file.ts",
          toolCallId: "tc-123",
          createdAt: Date.now(),
        },
      });

      await useAppStore.getState().resolvePermissionPrompt("perm-bg-1", "deny");

      const state = useAppStore.getState();
      // Active messages untouched
      expect(state.messages).toEqual(activeMsgs);
      // Background conversation messages updated with optimistic error
      const updatedBgMsgs = state.messagesByConversation["conv-bg"];
      expect(updatedBgMsgs?.[0]?.liveToolCalls?.[0]?.status).toBe("error");
      expect(state.permissionPrompt).toBeNull();
    });
  });

  describe("deleteConversation State Reset", () => {
    it("resets checkpoints, subagents, questionPrompt, and permissionPrompt when active conversation is deleted", async () => {
      mockApiDelete.mockResolvedValueOnce({ ok: true });

      useAppStore.setState({
        conversations: [{ id: "conv-active", title: "Active", mode: "agent" } as any],
        activeConversationId: "conv-active",
        messages: [{ id: "m1", role: "user", content: "hi", createdAt: new Date().toISOString() }],
        checkpoints: [{ id: "cp-1", label: "Initial" } as any],
        subagents: [{ id: "sa-1", name: "Researcher" } as any],
        questionPrompt: { id: "qp-1", conversationId: "conv-active", toolCallId: "tc-1", questions: [], createdAt: Date.now() },
        permissionPrompt: { id: "pp-1", action: "cmd", target: "ls", createdAt: Date.now() },
      });

      await useAppStore.getState().deleteConversation("conv-active");

      const state = useAppStore.getState();
      expect(state.activeConversationId).toBeNull();
      expect(state.messages).toEqual([]);
      expect(state.checkpoints).toEqual([]);
      expect(state.subagents).toEqual([]);
      expect(state.questionPrompt).toBeNull();
      expect(state.permissionPrompt).toBeNull();
    });
  });

  describe("openFileTab LRU Eviction with Split Editor Protection", () => {
    it("protects both activeFileTab and splitEditorFile when evicting at MAX_OPEN_TABS", () => {
      const initialTabs = [
        "tab-0.ts",
        "tab-1.ts",
        "tab-2.ts",
        "tab-3.ts",
        "tab-4.ts",
        "tab-5.ts",
        "tab-6.ts",
        "tab-7.ts",
        "tab-8.ts",
        "tab-9.ts", // 10 tabs (MAX_OPEN_TABS)
      ];

      useAppStore.setState({
        openFiles: [...initialTabs],
        activeFileTab: "tab-0.ts",
        splitEditorFile: "tab-1.ts",
      });

      // Opening a new 11th tab should evict the first non-active, non-split tab (which is tab-2.ts)
      useAppStore.getState().openFileTab("tab-new.ts");

      const state = useAppStore.getState();
      expect(state.openFiles).toContain("tab-0.ts"); // activeFileTab preserved
      expect(state.openFiles).toContain("tab-1.ts"); // splitEditorFile preserved
      expect(state.openFiles).not.toContain("tab-2.ts"); // evicted
      expect(state.openFiles).toContain("tab-new.ts"); // newly added
      expect(state.openFiles.length).toBe(10);
      expect(state.activeFileTab).toBe("tab-new.ts");
    });
  });

  describe("Parallel Chats & Cross-Session Isolation", () => {
    it("stores and scopes permission prompts per conversation without overwriting active prompt", () => {
      useAppStore.setState({
        activeConversationId: "conv-1",
        permissionPrompt: null,
        permissionPromptsByConversation: {},
      });

      // Background chat requests permission
      useAppStore.getState().setPermissionPrompt(
        {
          id: "perm-bg",
          conversationId: "conv-2",
          action: "execute_command",
          target: "npm test",
          createdAt: Date.now(),
        },
        "conv-2",
      );

      let state = useAppStore.getState();
      expect(state.permissionPromptsByConversation["conv-2"]?.id).toBe("perm-bg");
      expect(state.permissionPrompt).toBeNull(); // Active conversation has no prompt

      // Active chat requests permission
      useAppStore.getState().setPermissionPrompt(
        {
          id: "perm-active",
          conversationId: "conv-1",
          action: "write_file",
          target: "index.ts",
          createdAt: Date.now(),
        },
        "conv-1",
      );

      state = useAppStore.getState();
      expect(state.permissionPromptsByConversation["conv-1"]?.id).toBe("perm-active");
      expect(state.permissionPromptsByConversation["conv-2"]?.id).toBe("perm-bg");
      expect(state.permissionPrompt?.id).toBe("perm-active");
    });

    it("queues concurrent prompts for one conversation and promotes on resolve", async () => {
      useAppStore.setState({
        activeConversationId: "conv-1",
        permissionPrompt: null,
        permissionPromptsByConversation: {},
        permissionPromptQueue: {},
      });

      const store = useAppStore.getState();
      expect(
        store.setPermissionPrompt(
          { id: "perm-1", action: "read_file", target: "a.ts", createdAt: Date.now() },
          "conv-1",
        ),
      ).toBe(true);
      expect(
        store.setPermissionPrompt(
          { id: "perm-2", action: "write_file", target: "b.ts", createdAt: Date.now() },
          "conv-1",
        ),
      ).toBe(true);
      // Duplicate re-delivery is ignored.
      expect(
        store.setPermissionPrompt(
          { id: "perm-2", action: "write_file", target: "b.ts", createdAt: Date.now() },
          "conv-1",
        ),
      ).toBe(false);

      let state = useAppStore.getState();
      expect(state.permissionPromptsByConversation["conv-1"]?.id).toBe("perm-1");
      expect(state.permissionPromptQueue["conv-1"]?.map((p) => p.id)).toEqual(["perm-2"]);

      mockApiPost.mockResolvedValueOnce({ ok: true });
      await useAppStore.getState().resolvePermissionPrompt("perm-1", "allow-once");

      state = useAppStore.getState();
      expect(state.permissionPromptsByConversation["conv-1"]?.id).toBe("perm-2");
      expect(state.permissionPromptQueue["conv-1"]).toBeUndefined();
      expect(state.permissionPrompt?.id).toBe("perm-2");
    });

    it("prunes expired queued prompts when a duplicate head prompt is redelivered", () => {
      const now = Date.now();
      useAppStore.setState({
        activeConversationId: "conv-1",
        permissionPrompt: null,
        permissionPromptsByConversation: {
          "conv-1": { id: "perm-head", conversationId: "conv-1", action: "read_file", target: "a.ts", createdAt: now },
        },
        permissionPromptQueue: {
          "conv-1": [
            {
              id: "perm-stale",
              conversationId: "conv-1",
              action: "write_file",
              target: "b.ts",
              createdAt: now - 65_000,
              ttlMs: 60_000,
            },
          ],
        },
      });

      const accepted = useAppStore.getState().setPermissionPrompt(
        { id: "perm-head", action: "read_file", target: "a.ts", createdAt: now },
        "conv-1",
      );

      expect(accepted).toBe(false);
      expect(useAppStore.getState().permissionPromptQueue["conv-1"]).toBeUndefined();
      expect(useAppStore.getState().permissionPromptsByConversation["conv-1"]?.id).toBe("perm-head");
    });

    it("honors custom TTL so entries survive while expired ones are pruned", () => {
      const now = Date.now();
      const aged = now - 180_000;
      useAppStore.setState({
        activeConversationId: "conv-1",
        permissionPrompt: null,
        permissionPromptsByConversation: {
          "conv-1": {
            id: "perm-long",
            conversationId: "conv-1",
            action: "command.run",
            target: "npm test",
            createdAt: aged,
            ttlMs: null,
          },
        },
        permissionPromptQueue: {
          "conv-1": [
            { id: "perm-stale", conversationId: "conv-1", action: "write_file", target: "b.ts", createdAt: aged, ttlMs: 60_000 },
            {
              id: "perm-long-queued",
              conversationId: "conv-1",
              action: "command.run",
              target: "npm build",
              createdAt: aged,
              ttlMs: null,
            },
          ],
        },
      });

      const accepted = useAppStore.getState().setPermissionPrompt(
        {
          id: "perm-long",
          action: "command.run",
          target: "npm test",
          createdAt: aged,
          ttlMs: null,
        },
        "conv-1",
      );

      expect(accepted).toBe(false);
      const state = useAppStore.getState();
      // The default-TTL entry expired; the subagent entry is still reviewable.
      expect(state.permissionPromptQueue["conv-1"]?.map((p) => p.id)).toEqual([
        "perm-long-queued",
      ]);
      expect(state.permissionPromptsByConversation["conv-1"]?.id).toBe("perm-long");
    });

    it("preempts a subagent prompt head when a main-agent prompt arrives", () => {
      const now = Date.now();
      useAppStore.setState({ activeConversationId: "conv-1" });
      useAppStore.getState().setPermissionPrompt(
        {
          id: "subagent-head",
          conversationId: "conv-1",
          subagentId: "sa-1",
          action: "cmd",
          target: "bg run",
          createdAt: now,
          ttlMs: SUBAGENT_PERMISSION_APPROVAL_TTL_MS,
        },
        "conv-1",
      );

      useAppStore.getState().setPermissionPrompt(
        {
          id: "main-urgent",
          conversationId: "conv-1",
          action: "cmd",
          target: "main run",
          createdAt: now,
        },
        "conv-1",
      );

      const state = useAppStore.getState();
      expect(state.permissionPromptsByConversation["conv-1"]?.id).toBe("main-urgent");
      expect(state.permissionPrompt?.id).toBe("main-urgent");
      expect(state.permissionPromptQueue["conv-1"]?.map((p) => p.id)).toEqual(["subagent-head"]);
    });

    it("restores conversation-scoped permission and question prompts on selectConversation", async () => {
      useAppStore.setState({
        activeConversationId: "conv-1",
        permissionPromptsByConversation: {
          "conv-2": {
            id: "perm-2",
            conversationId: "conv-2",
            action: "cmd",
            target: "git status",
            createdAt: Date.now(),
          },
        },
        questionPromptsByConversation: {
          "conv-2": {
            id: "quest-2",
            conversationId: "conv-2",
            toolCallId: "tc-2",
            questions: [{ question: "Deploy now?", options: ["Yes", "No"] }],
            createdAt: Date.now(),
          },
        },
      });

      mockApiGet.mockResolvedValue({ conversation: { id: "conv-2", messages: [] } });

      await useAppStore.getState().selectConversation("conv-2");

      const state = useAppStore.getState();
      expect(state.activeConversationId).toBe("conv-2");
      expect(state.permissionPrompt?.id).toBe("perm-2");
      expect(state.questionPrompt?.id).toBe("quest-2");
    });

    it("isolates background message streaming so active messages are never contaminated", () => {
      const activeMsgs = [{ id: "m-active-1", role: "user" as const, content: "hello from active", createdAt: new Date().toISOString() }];
      useAppStore.setState({
        activeConversationId: "conv-active",
        messages: [...activeMsgs],
        messagesByConversation: {
          "conv-active": [...activeMsgs],
        },
        streamingStateByConversation: {
          "conv-bg": { isStreaming: true, streamingMessageId: "m-bg-assistant" },
        },
      });

      // Streaming events arriving for background conversation
      useAppStore.getState().appendAssistantPlaceholder("m-bg-assistant", "conv-bg");
      useAppStore.getState().flushStreamingBatch({
        text: [{ id: "m-bg-assistant", text: "Background text delta", convId: "conv-bg" }],
      });
      useAppStore.getState().startToolCall("tc-bg-1", "edit_file", "conv-bg");
      useAppStore.getState().finishToolCall("tc-bg-1", { path: "src/test.ts" }, true, "conv-bg");

      const state = useAppStore.getState();
      // Active messages must remain exactly unchanged!
      expect(state.messages).toEqual(activeMsgs);

      // Background messages must contain the assistant message with its tool calls
      const bgMsgs = state.messagesByConversation["conv-bg"];
      expect(bgMsgs).toBeDefined();
      expect(bgMsgs?.length).toBe(1);
      expect(bgMsgs?.[0]?.content).toBe("Background text delta");
      expect(bgMsgs?.[0]?.liveToolCalls?.[0]?.name).toBe("edit_file");
      expect(bgMsgs?.[0]?.liveToolCalls?.[0]?.status).toBe("done");
    });

    it("refreshes background conversation messages without discarding server updates", async () => {
      useAppStore.setState({
        activeConversationId: "conv-active",
        messages: [{ id: "m-act", role: "user", content: "active text", createdAt: new Date().toISOString() }],
        messagesByConversation: {},
      });

      mockApiGet.mockResolvedValueOnce({
        conversation: {
          id: "conv-bg",
          isAgentRunning: false,
          messages: [
            { id: "m-bg-1", role: "user", content: "background task", createdAt: new Date().toISOString() },
            { id: "m-bg-2", role: "assistant", content: "completed work in background", createdAt: new Date().toISOString() },
          ],
        },
      });

      await useAppStore.getState().refreshMessages("conv-bg");

      const state = useAppStore.getState();
      // Active messages remain untouched
      expect(state.messages[0]?.content).toBe("active text");

      // Background conversation cache is populated with server messages
      const bgMsgs = state.messagesByConversation["conv-bg"];
      expect(bgMsgs?.length).toBe(2);
      expect(bgMsgs?.[1]?.content).toBe("completed work in background");
    });

    it("clears prompts globally across all sessions when prompt is null without conversationId", () => {
      useAppStore.setState({
        activeConversationId: "conv-1",
        permissionPrompt: { id: "p1", conversationId: "conv-1", action: "test", target: "echo", createdAt: 1 },
        questionPrompt: { id: "q1", conversationId: "conv-1", toolCallId: "tc-1", questions: [], createdAt: 1 },
        permissionPromptsByConversation: {
          "conv-1": { id: "p1", conversationId: "conv-1", action: "test", target: "echo", createdAt: 1 },
          "conv-2": { id: "p2", conversationId: "conv-2", action: "test2", target: "echo2", createdAt: 2 },
        },
        permissionPromptQueue: {
          "conv-3": [{ id: "p3", conversationId: "conv-3", action: "test3", target: "echo3", createdAt: 3 }],
        },
        questionPromptsByConversation: {
          "conv-1": { id: "q1", conversationId: "conv-1", toolCallId: "tc-1", questions: [], createdAt: 1 },
          "conv-2": { id: "q2", conversationId: "conv-2", toolCallId: "tc-2", questions: [], createdAt: 2 },
        },
      });

      // Global clear
      useAppStore.getState().setQuestionPrompt(null);
      useAppStore.getState().setPermissionPrompt(null);

      const state = useAppStore.getState();
      expect(state.permissionPrompt).toBeNull();
      expect(state.questionPrompt).toBeNull();
      expect(state.permissionPromptsByConversation).toEqual({});
      expect(state.permissionPromptQueue).toEqual({});
      expect(state.questionPromptsByConversation).toEqual({});
    });

    it("clears prompt for specific background session without disturbing active session", () => {
      useAppStore.setState({
        activeConversationId: "conv-1",
        permissionPrompt: { id: "p1", conversationId: "conv-1", action: "test", target: "echo", createdAt: 1 },
        questionPrompt: { id: "q1", conversationId: "conv-1", toolCallId: "tc-1", questions: [], createdAt: 1 },
        permissionPromptsByConversation: {
          "conv-1": { id: "p1", conversationId: "conv-1", action: "test", target: "echo", createdAt: 1 },
          "conv-2": { id: "p2", conversationId: "conv-2", action: "test2", target: "echo2", createdAt: 2 },
        },
        permissionPromptQueue: {
          "conv-2": [{ id: "p2b", conversationId: "conv-2", action: "test2b", target: "echo2b", createdAt: 2 }],
        },
        questionPromptsByConversation: {
          "conv-1": { id: "q1", conversationId: "conv-1", toolCallId: "tc-1", questions: [], createdAt: 1 },
          "conv-2": { id: "q2", conversationId: "conv-2", toolCallId: "tc-2", questions: [], createdAt: 2 },
        },
      });

      // Clear specific background session conv-2
      useAppStore.getState().setQuestionPrompt(null, "conv-2");
      useAppStore.getState().setPermissionPrompt(null, "conv-2");

      const state = useAppStore.getState();
      // Active prompt is preserved
      expect(state.permissionPrompt?.id).toBe("p1");
      expect(state.questionPrompt?.id).toBe("q1");
      expect(state.permissionPromptsByConversation["conv-1"]?.id).toBe("p1");
      expect(state.questionPromptsByConversation["conv-1"]?.id).toBe("q1");
      // Background session conv-2 is cleared (head and queue)
      expect(state.permissionPromptsByConversation["conv-2"]).toBeUndefined();
      expect(state.permissionPromptQueue["conv-2"]).toBeUndefined();
      expect(state.questionPromptsByConversation["conv-2"]).toBeUndefined();
    });
  });

  describe("Conversation Refresh Merge Fidelity (parallel chats)", () => {
    const toolCalls: LiveToolCall[] = [
      {
        id: "tc-1",
        name: "read_file",
        args: JSON.stringify({ path: "a.ts" }),
        parsedArgs: { path: "a.ts" },
        status: "done",
        result: { path: "a.ts" },
      },
    ];

    const localAssistant = {
      id: "m-1",
      role: "assistant" as const,
      content: "done",
      createdAt: new Date().toISOString(),
      latencyMs: 4321,
      liveToolCalls: toolCalls,
    };

    it("preserves measured latency and tool-call identity when the server row reports 0ms", async () => {
      useAppStore.setState({
        activeConversationId: "conv-bg",
        messages: [localAssistant],
        messagesByConversation: { "conv-bg": [localAssistant] },
      });

      mockApiGet.mockResolvedValueOnce({
        conversation: {
          id: "conv-bg",
          isAgentRunning: false,
          messages: [
            {
              id: "m-1",
              role: "assistant",
              content: "done",
              createdAt: localAssistant.createdAt,
              latencyMs: 0,
              toolCalls: [
                { id: "tc-1", name: "read_file", args: JSON.stringify({ path: "a.ts" }), status: "done", result: { path: "a.ts" } },
              ],
            },
          ],
        },
      });

      await useAppStore.getState().refreshMessages("conv-bg");

      const merged = useAppStore.getState().messagesByConversation["conv-bg"]?.[0];
      expect(merged?.latencyMs).toBe(4321);
      // Same array reference — memoized rows skip re-rendering on refresh.
      expect(merged?.liveToolCalls).toBe(toolCalls);
    });

    it("prefers the server latency when it was measured", async () => {
      useAppStore.setState({
        activeConversationId: "conv-bg",
        messages: [localAssistant],
        messagesByConversation: { "conv-bg": [localAssistant] },
      });

      mockApiGet.mockResolvedValueOnce({
        conversation: {
          id: "conv-bg",
          isAgentRunning: false,
          messages: [
            {
              id: "m-1",
              role: "assistant",
              content: "done",
              createdAt: localAssistant.createdAt,
              latencyMs: 9000,
              toolCalls: [
                { id: "tc-1", name: "read_file", args: JSON.stringify({ path: "a.ts" }), status: "done", result: { path: "a.ts" } },
              ],
            },
          ],
        },
      });

      await useAppStore.getState().refreshMessages("conv-bg");

      const merged = useAppStore.getState().messagesByConversation["conv-bg"]?.[0];
      expect(merged?.latencyMs).toBe(9000);
      expect(merged?.liveToolCalls).toBe(toolCalls);
    });

    it("dedupes concurrent snapshot fetches for the same conversation", async () => {
      let resolveGet: ((value: unknown) => void) | undefined;
      mockApiGet.mockImplementationOnce(
        () => new Promise((resolve) => { resolveGet = resolve as (value: unknown) => void; }) as Promise<never>,
      );

      const first = useAppStore.getState().refreshMessages("conv-dedupe");
      const second = useAppStore.getState().refreshMessages("conv-dedupe");
      expect(mockApiGet).toHaveBeenCalledTimes(1);

      resolveGet?.({ conversation: { id: "conv-dedupe", isAgentRunning: false, messages: [] } });
      await Promise.all([first, second]);

      // The in-flight entry clears once settled — later refreshes fetch again.
      mockApiGet.mockResolvedValueOnce({
        conversation: { id: "conv-dedupe", isAgentRunning: false, messages: [] },
      });
      await useAppStore.getState().refreshMessages("conv-dedupe");
      expect(mockApiGet).toHaveBeenCalledTimes(2);
    });

    it("keeps a preserved local-only user message in send order instead of appending it after server rows", async () => {
      const localUser = {
        id: "m-local-cmd",
        role: "user" as const,
        content: "/help",
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      useAppStore.setState({
        activeConversationId: "conv-order",
        messages: [localUser],
        messagesByConversation: { "conv-order": [localUser] },
      });

      // Server snapshot lacks the user row (e.g. /clear deleted it, or a
      // command turn persisted only the assistant confirmation).
      mockApiGet.mockResolvedValueOnce({
        conversation: {
          id: "conv-order",
          isAgentRunning: false,
          messages: [
            {
              id: "m-confirm",
              role: "assistant",
              content: "Conversation cleared.",
              createdAt: "2026-01-01T00:00:05.000Z",
            },
          ],
        },
      });

      await useAppStore.getState().refreshMessages("conv-order");

      const msgs = useAppStore.getState().messagesByConversation["conv-order"];
      expect(msgs?.map((m) => m.id)).toEqual(["m-local-cmd", "m-confirm"]);
    });
  });

  describe("Office Studio Routing & State Management", () => {
    it("routes office documents (.pptx, .docx, .pdf) exclusively to the Office tab without adding to openFiles", () => {
      useAppStore.setState({
        openFiles: ["src/index.ts"],
        activeFileTab: "src/index.ts",
        rightPanelTab: "files",
        activeOfficePath: null,
        officeRefreshNonce: 0,
      });

      useAppStore.getState().openFileTab("presentation.pptx");
      const state1 = useAppStore.getState();
      expect(state1.rightPanelTab).toBe("office");
      expect(state1.rightPanelOpen).toBe(true);
      expect(state1.activeOfficePath).toBe("presentation.pptx");
      expect(state1.officeRefreshNonce).toBe(1);
      expect(state1.openFiles).not.toContain("presentation.pptx");
      expect(state1.activeFileTab).toBe("src/index.ts");

      useAppStore.getState().openFileTab("docs/summary.docx");
      const state2 = useAppStore.getState();
      expect(state2.rightPanelTab).toBe("office");
      expect(state2.activeOfficePath).toBe("docs/summary.docx");
      expect(state2.officeRefreshNonce).toBe(2);
      expect(state2.openFiles).not.toContain("docs/summary.docx");

      useAppStore.getState().openFileTab("report.pdf");
      const state3 = useAppStore.getState();
      expect(state3.rightPanelTab).toBe("office");
      expect(state3.activeOfficePath).toBe("report.pdf");
      expect(state3.officeRefreshNonce).toBe(3);
      expect(state3.openFiles).not.toContain("report.pdf");
    });

    it("tracks activeOfficePath and increments officeRefreshNonce via triggerOfficeRefresh", () => {
      useAppStore.setState({ activeOfficePath: null, officeRefreshNonce: 10 });

      useAppStore.getState().setActiveOfficePath("decks/q4-review.pptx");
      expect(useAppStore.getState().activeOfficePath).toBe("decks/q4-review.pptx");
      expect(useAppStore.getState().officeRefreshNonce).toBe(10);

      useAppStore.getState().triggerOfficeRefresh();
      expect(useAppStore.getState().officeRefreshNonce).toBe(11);

      useAppStore.getState().setActiveOfficePath(null);
      expect(useAppStore.getState().activeOfficePath).toBeNull();
    });
  });

  describe("Background Command Message Reconciliation", () => {
    it("reconciles running tool calls in messages and messagesByConversation on stopBackgroundCommand and reconcileBackgroundCommandUpdate", async () => {
      const convId = "conv-bg-sync";
      const msgWithRunningCards = {
        id: "msg-bg-1",
        role: "assistant" as const,
        content: "",
        createdAt: new Date(1000).toISOString(),
        liveToolCalls: [
          {
            id: "tc-bg-1",
            name: "run_command",
            args: JSON.stringify({ command: "npm run dev" }),
            parsedArgs: { command: "npm run dev" },
            status: "done" as const,
            ok: true,
            result: {
              status: "running",
              running: true,
              commandId: "conv-bg-sync:cmd_1",
              command: "npm run dev",
            },
          },
          {
            id: "tc-bg-2",
            name: "run_command",
            args: JSON.stringify({ command: "sleep 30" }),
            parsedArgs: { command: "sleep 30" },
            status: "running" as const,
          },
        ],
      };

      useAppStore.setState({
        activeConversationId: convId,
        messages: [msgWithRunningCards],
        messagesByConversation: { [convId]: [msgWithRunningCards] },
        backgroundCommands: {
          running: [
            {
              commandId: "conv-bg-sync:cmd_1",
              execId: "exec-1",
              conversationId: convId,
              command: "npm run dev",
              startedAt: 1000,
              elapsedMs: 200,
              status: "running",
            },
            {
              commandId: "conv-bg-sync:cmd_2",
              execId: "exec-2",
              conversationId: convId,
              command: "sleep 30",
              startedAt: 1050,
              elapsedMs: 150,
              status: "running",
            },
          ],
          recentCompleted: [],
          hydrated: true,
          serverBootId: "boot-1",
        },
      });

      mockApiPost.mockResolvedValueOnce({
        ok: true,
        stoppedCount: 1,
        running: [
          {
            commandId: "conv-bg-sync:cmd_2",
            execId: "exec-2",
            conversationId: convId,
            command: "sleep 30",
            startedAt: 1050,
            elapsedMs: 300,
            status: "running",
          },
        ],
        recentCompleted: [
          {
            commandId: "conv-bg-sync:cmd_1",
            execId: "exec-1",
            conversationId: convId,
            command: "npm run dev",
            startedAt: 1000,
            elapsedMs: 300,
            status: "stopped",
            exitCode: 143,
            completedAt: 1300,
          },
        ],
        serverBootId: "boot-1",
      });

      const stopped = await useAppStore.getState().stopBackgroundCommand("conv-bg-sync:cmd_1", convId);
      expect(stopped).toBe(true);

      const tc1AfterStop = useAppStore.getState().messages[0].liveToolCalls?.[0];
      expect(tc1AfterStop?.status).toBe("done");
      expect((tc1AfterStop?.result as { running?: boolean; status?: string; exitCode?: number })?.running).toBe(false);
      expect((tc1AfterStop?.result as { status?: string })?.status).toBe("stopped");
      expect((tc1AfterStop?.result as { exitCode?: number })?.exitCode).toBe(143);
      expect(
        (useAppStore.getState().messagesByConversation[convId]?.[0].liveToolCalls?.[0]?.result as { running?: boolean })
          ?.running,
      ).toBe(false);

      // Reconcile the second still-running card (status === "running", no commandId on tc yet) via SSE update
      useAppStore.getState().reconcileBackgroundCommandUpdate({
        commandId: "conv-bg-sync:cmd_2",
        execId: "exec-2",
        conversationId: convId,
        command: "sleep 30",
        startedAt: 1050,
        elapsedMs: 500,
        status: "stopped",
        exitCode: 143,
        completedAt: 1550,
      });

      const tc2AfterSse = useAppStore.getState().messages[0].liveToolCalls?.[1];
      expect(tc2AfterSse?.status).toBe("done");
      expect((tc2AfterSse?.result as { status?: string; running?: boolean })?.status).toBe("stopped");
      expect((tc2AfterSse?.result as { running?: boolean })?.running).toBe(false);
    });
  });

  describe("Realtime Compaction Summary Placement", () => {
    it("inserts compaction summary before active streaming assistant placeholder and adjusts assistant timestamp", () => {
      useAppStore.setState({
        activeConversationId: "conv-compact",
        streamingMessageId: "asst-streaming-1",
        messages: [
          {
            id: "user-msg-1",
            role: "user",
            content: "continue",
            createdAt: new Date(1000).toISOString(),
          },
          {
            id: "asst-streaming-1",
            role: "assistant",
            content: "",
            createdAt: new Date(1100).toISOString(),
            streaming: true,
          },
        ],
        messagesByConversation: {
          "conv-compact": [
            {
              id: "user-msg-1",
              role: "user",
              content: "continue",
              createdAt: new Date(1000).toISOString(),
            },
            {
              id: "asst-streaming-1",
              role: "assistant",
              content: "",
              createdAt: new Date(1100).toISOString(),
              streaming: true,
            },
          ],
        },
      });

      useAppStore.getState().insertCompactionSummary(
        {
          id: "summary-msg-1",
          role: "user",
          content: '<context_summary compacted="true">\nSummary text\n</context_summary>',
          createdAt: new Date(5000).toISOString(),
        },
        "conv-compact",
      );

      const msgs = useAppStore.getState().messages;
      expect(msgs).toHaveLength(3);
      expect(msgs[0].id).toBe("user-msg-1");
      expect(msgs[1].id).toBe("summary-msg-1");
      expect(msgs[2].id).toBe("asst-streaming-1");
      expect(new Date(msgs[2].createdAt).getTime()).toBeGreaterThan(new Date(msgs[1].createdAt).getTime());
    });
  });

  describe("Browser Layout Focus, Error Propagation, Coalesced Git & Subagent Reducer", () => {
    it("syncs browserActivity with browserAgentActive and manages focusBrowserPanel / restoreChatLayout / toggleChatCollapsed", () => {
      useAppStore.setState({
        activeConversationId: "conv-1",
        sidebarCollapsed: false,
        browserAgentActive: false,
        browserActivity: { active: false, source: null, tool: null, url: null, conversationId: null },
        chatLayoutMode: "normal",
        preBrowserLayout: null,
        userPinnedChatLayout: false,
        chatPeekOpen: false,
      });

      const store = useAppStore.getState();
      store.setBrowserActivity({ active: true, source: "subagent", tool: "browser_open", url: "http://localhost:3000", conversationId: "conv-1" });
      expect(useAppStore.getState().browserAgentActive).toBe(true);
      expect(useAppStore.getState().browserActivity.source).toBe("subagent");

      store.focusBrowserPanel({ mode: "compact", currentLayout: [25, 50, 25] });
      expect(useAppStore.getState().rightPanelOpen).toBe(true);
      expect(useAppStore.getState().rightPanelTab).toBe("browser");
      expect(useAppStore.getState().chatLayoutMode).toBe("compact");
      expect(useAppStore.getState().preBrowserLayout).toEqual({
        sidebarCollapsed: false,
        layout: [25, 50, 25],
      });

      store.toggleChatCollapsed({ currentLayout: [25, 50, 25] });
      expect(useAppStore.getState().chatLayoutMode).toBe("collapsed");
      expect(useAppStore.getState().userPinnedChatLayout).toBe(true);

      store.restoreChatLayout();
      expect(useAppStore.getState().chatLayoutMode).toBe("normal");
      expect(useAppStore.getState().sidebarCollapsed).toBe(false);
      expect(useAppStore.getState().preBrowserLayout).toBeNull();
      // While browserActivity is active, restoring chat pins layout so next tool call won't fight user
      expect(useAppStore.getState().userPinnedChatLayout).toBe(true);

      store.setRightPanelOpen(false);
      expect(useAppStore.getState().rightPanelOpen).toBe(false);
      expect(useAppStore.getState().browserAutoFocusDismissed).toBe(true);

      store.setBrowserActivity(null);
      expect(useAppStore.getState().browserAgentActive).toBe(false);
      expect(useAppStore.getState().browserActivity.source).toBeNull();
    });

    it("refreshes skills from /api/skills and handles updateMcpServer / configurePlugin", async () => {
      mockApiGet.mockResolvedValueOnce({
        skills: [{ id: "sk-1", name: "my-skill", type: "skill", version: "1.0.0", source: "local", enabled: true, createdAt: "" }],
      });
      await useAppStore.getState().refreshSkills();
      expect(mockApiGet).toHaveBeenCalledWith("/api/skills");
      expect(useAppStore.getState().skills).toHaveLength(1);

      useAppStore.setState({
        mcpServers: [{ id: "mcp-1", name: "fs", transport: "stdio", status: "disconnected", createdAt: "" }],
        plugins: [{ id: "pl-1", name: "p", type: "plugin", version: "1.0.0", source: "local", enabled: true, createdAt: "" }],
      });
      mockApiPatch.mockResolvedValueOnce({
        server: { id: "mcp-1", name: "fs-2", transport: "stdio", status: "connected", createdAt: "" },
      });
      const updatedServer = await useAppStore.getState().updateMcpServer("mcp-1", { name: "fs-2" });
      expect(updatedServer?.name).toBe("fs-2");
      expect(useAppStore.getState().mcpServers[0].name).toBe("fs-2");

      mockApiPatch.mockResolvedValueOnce({
        plugin: { id: "pl-1", name: "p", type: "plugin", version: "1.0.0", source: "local", enabled: true, createdAt: "", config: { token: "***" } } as any,
      });
      const updatedPlugin = await useAppStore.getState().configurePlugin("pl-1", { token: "secret" });
      expect(updatedPlugin).not.toBeNull();
    });

    it("surfaces errors with toast and returns false instead of swallowing rejections", async () => {
      useAppStore.setState({
        conversations: [{ id: "c1", title: "One", mode: "agent", pinned: false } as any],
        mcpServers: [{ id: "m1", name: "M", transport: "stdio", status: "disconnected", createdAt: "" }],
        plugins: [{ id: "p1", name: "P", type: "plugin", version: "1.0.0", source: "local", enabled: true, createdAt: "" }],
      });
      mockApiPatch.mockRejectedValue(new ApiRequestError("Rename denied", undefined, 403));
      mockApiDelete.mockRejectedValue(new ApiRequestError("Delete denied", undefined, 403));
      mockApiPost.mockRejectedValue(new ApiRequestError("Connect failed", undefined, 500));

      expect(await useAppStore.getState().renameConversation("c1", "Two")).toBe(false);
      expect(await useAppStore.getState().togglePin("c1")).toBe(false);
      expect(await useAppStore.getState().deleteConversation("c1")).toBe(false);
      expect(await useAppStore.getState().connectMcpServer("m1")).toBe(false);
      expect(useAppStore.getState().mcpServers[0].status).toBe("error");
      expect(await useAppStore.getState().deleteMcpServer("m1")).toBe(false);
      expect(await useAppStore.getState().togglePlugin("p1", false)).toBe(false);
      expect(await useAppStore.getState().deletePlugin("p1")).toBe(false);
      expect(toast.error).toHaveBeenCalledTimes(7);
    });

    it("coalesces concurrent refreshGitStatus calls into at most one follow-up fetch", async () => {
      let resolveFirst!: (v: unknown) => void;
      mockApiGet
        .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }) as any)
        .mockResolvedValueOnce({ isRepo: true, status: { branch: "main", ahead: 1, behind: 0 } });

      const p1 = useAppStore.getState().refreshGitStatus();
      const p2 = useAppStore.getState().refreshGitStatus();
      const p3 = useAppStore.getState().refreshGitStatus();

      resolveFirst({ isRepo: true, status: { branch: "main", ahead: 0, behind: 0 } });
      await Promise.all([p1, p2, p3]);

      expect(mockApiGet).toHaveBeenCalledTimes(2);
      expect(useAppStore.getState().gitStatus?.ahead).toBe(1);
    });

    it("applies normalized snapshot, partial, and terminal clear via applySubagentStreamEvent", () => {
      const store = useAppStore.getState();
      store.applySubagentStreamEvent({
        type: "snapshot",
        conversationId: "conv-sa",
        subagents: [
          {
            id: "sa-1",
            conversationId: "conv-sa",
            name: "Worker",
            task: "Audit",
            status: "running",
            createdAt: "2026-11-24T20:00:00.000Z",
            updatedAt: "2026-11-24T20:00:00.000Z",
          },
        ],
      });
      expect(useAppStore.getState().subagentsById["sa-1"]?.status).toBe("running");

      store.applySubagentStreamEvent({
        type: "partial",
        conversationId: "conv-sa",
        sessionId: "sa-1",
        partial: {
          content: "Scanning...",
          toolCalls: [{ id: "tc-1", name: "read_file", status: "running" }],
        },
      });
      expect(useAppStore.getState().subagentPartialsById["sa-1"]?.toolCalls).toHaveLength(1);
      expect(useAppStore.getState().subagentsById["sa-1"]?.partial?.content).toBe("Scanning...");

      store.applySubagentStreamEvent({
        type: "update",
        conversationId: "conv-sa",
        subagents: [
          {
            id: "sa-1",
            conversationId: "conv-sa",
            name: "Worker",
            task: "Audit",
            status: "completed",
            createdAt: "2026-11-24T20:00:00.000Z",
            updatedAt: "2026-11-24T20:01:00.000Z",
          },
        ],
      });
      expect(useAppStore.getState().subagentPartialsById["sa-1"]).toBeUndefined();
    });

    it("leaves DEFAULT_SYSTEM_PROMPT empty, persists custom instructions, and strips legacy default", async () => {
      expect(DEFAULT_SYSTEM_PROMPT).toBe("");
      const storeMap = new Map<string, string>();
      vi.stubGlobal("window", {
        localStorage: {
          getItem: (k: string) => storeMap.get(k) ?? null,
          setItem: (k: string, v: string) => {
            storeMap.set(k, v);
          },
          removeItem: (k: string) => {
            storeMap.delete(k);
          },
        },
      });
      try {
        useAppStore.setState({
          activeConversationId: "conv-sp",
          conversations: [
            {
              id: "conv-sp",
              title: "Test",
              provider: "openai",
              model: "gpt-4o",
              mode: "agent",
              systemPrompt:
                "You are HermOS, a highly realistic, strict, and powerful agentic IDE assistant. Be concise, precise, and correct. Avoid hallucinations, mock/placeholder code, stubs, and AI slop. Use modern stacks (Next.js, React, Vite, Node.js) for building new projects instead of basic HTML/JS/CSS. If the user makes incorrect assumptions, point them out and offer honest, correct paths forward.",
              pinned: false,
              createdAt: "2026-11-28T00:00:00.000Z",
              updatedAt: "2026-11-28T00:00:00.000Z",
            },
          ],
        });

        useAppStore.getState().syncSelectionFromActive();
        expect(useAppStore.getState().systemPrompt).toBe("");

        mockApiPatch.mockResolvedValueOnce({ conversation: { id: "conv-sp" } } as any);
        useAppStore.getState().setSystemPrompt("Always reply using Python 3.12 and plain CSS.");
        expect(useAppStore.getState().systemPrompt).toBe("Always reply using Python 3.12 and plain CSS.");
        expect(storeMap.get("hermos:system-prompt")).toBe(
          "Always reply using Python 3.12 and plain CSS.",
        );
        expect(mockApiPatch).toHaveBeenCalledWith("/api/conversations/conv-sp", {
          systemPrompt: "Always reply using Python 3.12 and plain CSS.",
        });

        useAppStore.setState({ systemPrompt: "" });
        useAppStore.getState().hydrateAppearance();
        expect(useAppStore.getState().systemPrompt).toBe("Always reply using Python 3.12 and plain CSS.");

        mockApiPatch.mockResolvedValueOnce({ conversation: { id: "conv-sp" } } as any);
        useAppStore.getState().setSystemPrompt("");
        expect(useAppStore.getState().systemPrompt).toBe("");
        expect(storeMap.get("hermos:system-prompt")).toBe("");
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("scopes project vs conversation dock tabs across switchWorkspace and selectConversation", async () => {
      const { createDockTabForPanel, LAUNCHER_TAB_ID } = await import("@/lib/dock-tabs");
      useAppStore.setState({
        workspaces: [
          { id: "ws-1", name: "ws1", rootDir: "/ws1", isActive: true },
          { id: "ws-2", name: "ws2", rootDir: "/ws2", isActive: false },
        ],
        activeWorkspace: { id: "ws-1", name: "ws1", rootDir: "/ws1", isActive: true },
        selectedProjectId: "ws-1",
        activeConversationId: "conv-1",
        rightPanelTab: "files",
        openDockTabs: [createDockTabForPanel("files")],
        activeDockTabId: "panel:files",
        dockProjectTabsByProject: {},
        dockActiveProjectTabByProject: {},
        dockConvTabsByConversation: {},
        dockActiveConvTabByConversation: {},
      });

      // Open project-scoped Terminal + file tab, plus conversation-scoped Browser tab
      useAppStore.getState().setRightPanelTab("terminal");
      useAppStore.getState().openFileDockTab("src/app.ts");
      const browserTabId = useAppStore.getState().openNewBrowserTab("https://example.com");
      expect(useAppStore.getState().activeDockTabId).toBe(browserTabId);

      // Office files route to the shared Office panel dock tab
      useAppStore.getState().openFileDockTab("reports/q4.xlsx");
      expect(useAppStore.getState().rightPanelTab).toBe("office");
      expect(useAppStore.getState().activeDockTabId).toBe("panel:office");

      // Switch workspace -> ws-2 gets clean project tabs while keeping conv-1's browser tab
      mockApiPost.mockResolvedValueOnce({
        workspace: { id: "ws-2", name: "ws2", rootDir: "/ws2", isDefault: false },
      } as any);
      mockApiGet.mockResolvedValue({ files: [], tree: [] } as any);
      await useAppStore.getState().switchWorkspace("ws-2", undefined, { skipAutoSelectConversation: true });

      const afterWs2 = useAppStore.getState();
      expect(afterWs2.openDockTabs.some((t) => t.filePath === "src/app.ts")).toBe(false);
      expect(afterWs2.openDockTabs.some((t) => t.id === browserTabId)).toBe(true);

      // Switch back to ws-1 -> project tabs (terminal + src/app.ts + office) restore cleanly
      mockApiPost.mockResolvedValueOnce({
        workspace: { id: "ws-1", name: "ws1", rootDir: "/ws1", isDefault: true },
      } as any);
      await useAppStore.getState().switchWorkspace("ws-1", undefined, { skipAutoSelectConversation: true });
      const afterWs1 = useAppStore.getState();
      expect(afterWs1.openDockTabs.some((t) => t.id === "panel:terminal")).toBe(true);
      expect(afterWs1.openDockTabs.some((t) => t.filePath === "src/app.ts")).toBe(true);

      // Switch conversation -> conv-2 gets empty conv tabs while keeping ws-1 project tabs
      mockApiGet.mockResolvedValueOnce({
        conversation: { id: "conv-2", title: "Two", provider: "openai", model: "gpt-4o", mode: "agent" },
        messages: [],
      } as any);
      await useAppStore.getState().selectConversation("conv-2");
      const afterConv2 = useAppStore.getState();
      expect(afterConv2.openDockTabs.some((t) => t.id === browserTabId)).toBe(false);
      expect(afterConv2.openDockTabs.some((t) => t.id === "panel:terminal")).toBe(true);

      // Switch back to conv-1 -> browserTabId restores; closing all tabs falls back to LAUNCHER_TAB_ID
      mockApiGet.mockResolvedValueOnce({
        conversation: { id: "conv-1", title: "One", provider: "openai", model: "gpt-4o", mode: "agent" },
        messages: [],
      } as any);
      await useAppStore.getState().selectConversation("conv-1");
      expect(useAppStore.getState().openDockTabs.some((t) => t.id === browserTabId)).toBe(true);

      for (const tab of [...useAppStore.getState().openDockTabs]) {
        useAppStore.getState().closeDockTab(tab.id);
      }
      expect(useAppStore.getState().openDockTabs).toEqual([]);
      expect(useAppStore.getState().activeDockTabId).toBe(LAUNCHER_TAB_ID);

      // Deleting conv-1 cleans its persisted dock map entries
      mockApiDelete.mockResolvedValueOnce({ ok: true } as any);
      await useAppStore.getState().deleteConversation("conv-1");
      expect(useAppStore.getState().dockConvTabsByConversation["conv-1"]).toBeUndefined();
      expect(useAppStore.getState().dockActiveConvTabByConversation["conv-1"]).toBeUndefined();
    });

    it("cleans openFiles, dirtyFileTabs, activeFileTab, and split state when closing a file Dock tab", async () => {
      const { LAUNCHER_TAB_ID } = await import("@/lib/dock-tabs");
      useAppStore.setState({
        openFiles: [],
        activeFileTab: null,
        dirtyFileTabs: [],
        splitEditorOpen: false,
        splitEditorFile: null,
        openDockTabs: [],
        activeDockTabId: LAUNCHER_TAB_ID,
      });

      useAppStore.getState().openFileDockTab("src/a.ts");
      useAppStore.getState().openFileDockTab("src/b.ts");
      useAppStore.getState().setFileTabDirty("src/a.ts", true);
      useAppStore.getState().setSplitEditorOpen(true);
      useAppStore.getState().setSplitEditorFile("src/b.ts");

      useAppStore.getState().closeDockTab("file:src/b.ts");
      let state = useAppStore.getState();
      expect(state.openFiles).toEqual(["src/a.ts"]);
      expect(state.splitEditorOpen).toBe(false);
      expect(state.splitEditorFile).toBeNull();

      useAppStore.getState().closeDockTab("file:src/a.ts");
      state = useAppStore.getState();
      expect(state.openFiles).toEqual([]);
      expect(state.dirtyFileTabs).toEqual([]);
      expect(state.activeFileTab).toBeNull();
    });

    it("prunes conversation-scoped dock tabs and repairs activeDockTabId on deleteConversation and bulkDeleteConversations", async () => {
      const { createDockTabForPanel, createBrowserDockTab, LAUNCHER_TAB_ID } = await import("@/lib/dock-tabs");
      const projTab = createDockTabForPanel("files");
      const convTab = createBrowserDockTab({ sessionKey: "conv:conv-del", url: "https://example.com" });

      useAppStore.setState({
        conversations: [{ id: "conv-del", title: "Delete Me" } as any],
        activeConversationId: "conv-del",
        openDockTabs: [projTab, convTab],
        activeDockTabId: convTab.id,
        rightPanelTab: "browser",
      });
      mockApiDelete.mockResolvedValueOnce({ ok: true } as any);
      await useAppStore.getState().deleteConversation("conv-del");

      let st = useAppStore.getState();
      expect(st.openDockTabs.map((t) => t.id)).toEqual([projTab.id]);
      expect(st.activeDockTabId).toBe(projTab.id);

      // Bulk delete cleans active conversation's dock tabs, subagents, and browserActivity
      const convOnlyTab = createBrowserDockTab({ sessionKey: "conv:conv-bulk-1", url: "https://a.test" });
      useAppStore.setState({
        conversations: [{ id: "conv-bulk-1", title: "Bulk 1" } as any],
        activeConversationId: "conv-bulk-1",
        openDockTabs: [convOnlyTab],
        activeDockTabId: convOnlyTab.id,
        subagents: [{ id: "sa-1" } as any],
        subagentsById: { "sa-1": { id: "sa-1" } as any },
        subagentPartialsById: { "sa-1": { text: "partial" } as any },
        browserAgentActive: true,
        browserActivity: {
          active: true,
          source: "agent",
          tool: "browser_open",
          url: "https://a.test",
          conversationId: "conv-bulk-1",
          sessionKey: "conv:conv-bulk-1",
          parentConversationId: null,
        },
      });
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ deleted: 1 }), { status: 200, headers: { "content-type": "application/json" } }),
      );
      mockApiGet.mockResolvedValueOnce({ conversations: [] } as any);
      try {
        await useAppStore.getState().bulkDeleteConversations(["conv-bulk-1"]);
      } finally {
        fetchSpy.mockRestore();
      }
      st = useAppStore.getState();
      expect(st.openDockTabs).toEqual([]);
      expect(st.activeDockTabId).toBe(LAUNCHER_TAB_ID);
      expect(st.subagents).toEqual([]);
      expect(st.subagentsById).toEqual({});
      expect(st.subagentPartialsById).toEqual({});
      expect(st.browserActivity.active).toBe(false);
    });

    it("batches streaming deltas atomically while preserving non-streaming message identities", () => {
      const olderUser = { id: "u-1", role: "user" as const, content: "hi", createdAt: "2026-01-01T00:00:00Z" };
      const olderAsst = { id: "a-1", role: "assistant" as const, content: "hello", createdAt: "2026-01-01T00:00:01Z" };
      const liveAsst = { id: "a-2", role: "assistant" as const, content: "", createdAt: "2026-01-01T00:00:02Z", streaming: true, segments: [] };

      useAppStore.setState({
        activeConversationId: "conv-batch",
        messages: [olderUser, olderAsst, liveAsst],
        messagesByConversation: { "conv-batch": [olderUser, olderAsst, liveAsst] },
      });

      useAppStore.getState().flushStreamingBatch({
        thinking: [{ id: "a-2", thinking: "pondering ", convId: "conv-batch" }],
        text: [{ id: "a-2", text: "answer ", convId: "conv-batch" }],
        compaction: [{ convId: "conv-batch", compactionId: "cmp-b1", delta: "summary", phase: "summarizing" }],
      });

      const st = useAppStore.getState();
      expect(st.messages[0]).toBe(olderUser);
      expect(st.messages[1]).toBe(olderAsst);
      expect(st.messages[2].thinking).toBe("pondering ");
      expect(st.messages[2].content).toBe("answer ");
      expect(st.compactionByConversation["conv-batch"]?.summaryText).toBe("summary");
    });
  });

  describe("Refresh / Hard-Refresh Conversation Persistence & Race Safety", () => {
    afterEach(() => {
      mockApiGet.mockReset();
      mockApiPost.mockReset();
    });

    function withMockLocalStorage(fn: (store: Map<string, string>) => Promise<void> | void) {
      const storageMap = new Map<string, string>();
      const prevWindow = (globalThis as { window?: unknown }).window;
      (globalThis as { window: unknown }).window = {
        setTimeout: globalThis.setTimeout,
        localStorage: {
          getItem: (k: string) => storageMap.get(k) ?? null,
          setItem: (k: string, v: string) => { storageMap.set(k, v); },
          removeItem: (k: string) => { storageMap.delete(k); },
        },
      };
      return Promise.resolve(fn(storageMap)).finally(() => {
        if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
        else (globalThis as { window: unknown }).window = prevWindow;
      });
    }

    it("persists activeConversationId and restores it + its messages across hydrate() (refresh/hard-refresh)", async () => {
      await withMockLocalStorage(async (storageMap) => {
        const conv: ConversationDTO = {
          id: "conv-persist-1",
          title: "Saved Chat",
          provider: "openai",
          model: "gpt-4o",
          systemPrompt: null,
          mode: "agent",
          pinned: false,
          workspaceId: null,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        };
        const historyMsg: MessageDTO = {
          id: "msg-hist-1",
          role: "user",
          content: "Keep my chat after refresh",
          createdAt: "2026-01-01T00:00:01Z",
        };

        useAppStore.setState({ conversations: [conv] });
        mockApiGet.mockImplementation(async (path: string) => {
          if (path === "/api/conversations/conv-persist-1") {
            return { conversation: { ...conv, messages: [historyMsg] } };
          }
          return {};
        });

        await useAppStore.getState().selectConversation("conv-persist-1");
        expect(storageMap.get("hermos:active-conversation")).toBe("conv-persist-1");

        // Simulate full page reload / hard refresh (fresh in-memory store state)
        useAppStore.setState({
          conversations: [],
          activeConversationId: null,
          messages: [],
          messagesByConversation: {},
        });

        mockApiGet.mockImplementation(async (path: string) => {
          if (path === "/api/auth/me") return { user: { id: "desktop-user", email: "desktop@hermos.local", role: "admin", provider: "local" } };
          if (path === "/api/providers") return { providers: [] };
          if (path === "/api/conversations") return { conversations: [conv] };
          if (path === "/api/conversations/conv-persist-1") {
            return { conversation: { ...conv, messages: [historyMsg] } };
          }
          return {};
        });

        await useAppStore.getState().hydrate();
        await vi.waitFor(() => {
          expect(useAppStore.getState().messages).toHaveLength(1);
        });

        expect(useAppStore.getState().activeConversationId).toBe("conv-persist-1");
        expect(useAppStore.getState().messages[0].content).toBe("Keep my chat after refresh");
      });
    });

    it("updates persisted activeConversationId when a pending conversation materializes", async () => {
      await withMockLocalStorage(async (storageMap) => {
        const pending = await useAppStore.getState().createConversation({ title: "Lazy Chat" });
        expect(pending).not.toBeNull();
        expect(storageMap.get("hermos:active-conversation")).toBe(pending!.id);

        const realConv: ConversationDTO = {
          id: "conv-real-mat",
          title: "Lazy Chat",
          provider: "openai",
          model: "gpt-4o",
          systemPrompt: null,
          mode: "agent",
          pinned: false,
          workspaceId: null,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        };
        mockApiPost.mockResolvedValueOnce({ conversation: realConv });

        const realId = await useAppStore.getState().ensureRealConversation(pending!.id);
        expect(realId).toBe("conv-real-mat");
        expect(storageMap.get("hermos:active-conversation")).toBe("conv-real-mat");
      });
    });

    it("still fetches persisted messages on selectConversation when agent is running on server after refresh (streamingMessageId is null)", async () => {
      const conv: ConversationDTO = {
        id: "conv-bg-stream",
        title: "Running Chat",
        provider: "openai",
        model: "gpt-4o",
        systemPrompt: null,
        mode: "agent",
        pinned: false,
        workspaceId: null,
        isAgentRunning: true,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      };
      const persistedMsg: MessageDTO = {
        id: "msg-running-1",
        role: "user",
        content: "Mid-run prompt",
        createdAt: "2026-01-01T00:00:01Z",
      };
      useAppStore.setState({
        conversations: [conv],
        streamingStateByConversation: {
          "conv-bg-stream": { isStreaming: true, streamingMessageId: null },
        },
      });
      mockApiGet.mockImplementation(async (path: string) => {
        if (path === "/api/conversations/conv-bg-stream") {
          return { conversation: { ...conv, messages: [persistedMsg] } };
        }
        return {};
      });

      await useAppStore.getState().selectConversation("conv-bg-stream");
      await vi.waitFor(() => {
        expect(useAppStore.getState().messages).toHaveLength(1);
      });
      expect(useAppStore.getState().messages[0].content).toBe("Mid-run prompt");
    });

    it("clears stale activeConversationId on 404 and retries refreshConversations once on transient failure", async () => {
      await withMockLocalStorage(async (storageMap) => {
        storageMap.set("hermos:active-conversation", "conv-deleted-elsewhere");
        let convListCalls = 0;
        mockApiGet.mockImplementation(async (path: string) => {
          if (path === "/api/auth/me") return { user: { id: "desktop-user", email: "desktop@hermos.local", role: "admin", provider: "local" } };
          if (path === "/api/providers") return { providers: [] };
          if (path === "/api/conversations") {
            convListCalls += 1;
            if (convListCalls === 1) throw new Error("Transient reset");
            return { conversations: [] };
          }
          if (path === "/api/conversations/conv-deleted-elsewhere") {
            throw new ApiRequestError("Conversation not found", "NOT_FOUND", 404);
          }
          return {};
        });

        await useAppStore.getState().hydrate();
        await vi.waitFor(() => {
          expect(useAppStore.getState().activeConversationId).toBeNull();
        });
        expect(convListCalls).toBe(2);
        expect(storageMap.has("hermos:active-conversation")).toBe(false);
      });
    });

    it("refreshes provider keys after sync before deciding the first-open auto-switch", async () => {
      await withMockLocalStorage(async () => {
        const calls: string[] = [];
        const synced = [
          { id: "puter" as const, name: "Puter", description: "", requiresKey: true, models: [] },
          {
            id: "ollama" as const,
            name: "Ollama",
            description: "",
            requiresKey: false,
            models: [{ id: "llama3.2", name: "llama3.2" }],
          },
        ];
        mockApiGet.mockImplementation(async (path: string) => {
          calls.push(path);
          if (path === "/api/auth/me") {
            return { user: { id: "desktop-user", email: "desktop@hermos.local", role: "admin", provider: "local" } };
          }
          if (path === "/api/providers") return { providers: [] };
          if (path === "/api/providers?sync=1") return { providers: synced };
          if (path === "/api/providers/keys") {
            return { keys: [{ provider: "puter", hasKey: true, isActive: true }] };
          }
          if (path === "/api/conversations") return { conversations: [] };
          return {};
        });
        useAppStore.setState({
          selectedProvider: "puter",
          selectedModel: "auto",
          activeConversationId: null,
          providers: [],
          providerKeys: [],
        });

        await useAppStore.getState().hydrate();
        await vi.waitFor(() => {
          expect(useAppStore.getState().providers).toEqual(synced);
        });

        const syncIndex = calls.indexOf("/api/providers?sync=1");
        const keysIndex = calls.indexOf("/api/providers/keys");
        expect(syncIndex).toBeGreaterThanOrEqual(0);
        expect(keysIndex).toBeGreaterThan(syncIndex);
        expect(useAppStore.getState().selectedProvider).toBe("puter");
        expect(useAppStore.getState().selectedModel).toBe("auto");
      });
    });

    it("ignores a stale deferred sync response after a newer provider refresh", async () => {
      await withMockLocalStorage(async () => {
        let resolveSync!: (value: { providers: unknown[] }) => void;
        const syncRequest = new Promise<{ providers: unknown[] }>((resolve) => {
          resolveSync = resolve;
        });
        let markSyncStarted!: () => void;
        const syncStarted = new Promise<void>((resolve) => {
          markSyncStarted = resolve;
        });
        const stale = [{ id: "puter", name: "Stale", description: "", requiresKey: true, models: [] }];
        const fresh = [{ id: "ollama", name: "Fresh", description: "", requiresKey: false, models: [] }];
        let providerListCalls = 0;
        mockApiGet.mockImplementation(async (path: string) => {
          if (path === "/api/auth/me") {
            return { user: { id: "desktop-user", email: "desktop@hermos.local", role: "admin", provider: "local" } };
          }
          if (path === "/api/providers") {
            providerListCalls += 1;
            return { providers: providerListCalls === 1 ? [] : fresh };
          }
          if (path === "/api/providers?sync=1") {
            markSyncStarted();
            return syncRequest;
          }
          if (path === "/api/providers/keys") return { keys: [] };
          if (path === "/api/conversations") return { conversations: [] };
          return {};
        });
        useAppStore.setState({
          selectedProvider: "puter",
          selectedModel: "auto",
          activeConversationId: null,
          providers: [],
          providerKeys: [],
        });

        await useAppStore.getState().hydrate();
        await syncStarted;
        await useAppStore.getState().refreshProviders();
        expect(useAppStore.getState().providers).toEqual(fresh);

        resolveSync({ providers: stale });
        await vi.waitFor(() => {
          expect(mockApiGet).toHaveBeenCalledWith("/api/providers/keys");
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(useAppStore.getState().providers).toEqual(fresh);
      });
    });

    it("auto-switches to a ready keyless provider only when the boot selection is untouched", async () => {
      await withMockLocalStorage(async () => {
        const synced = [
          { id: "puter" as const, name: "Puter", description: "", requiresKey: true, models: [] },
          {
            id: "ollama" as const,
            name: "Ollama",
            description: "",
            requiresKey: false,
            models: [{ id: "llama3.2", name: "llama3.2" }],
          },
        ];
        mockApiGet.mockImplementation(async (path: string) => {
          if (path === "/api/auth/me") {
            return { user: { id: "desktop-user", email: "desktop@hermos.local", role: "admin", provider: "local" } };
          }
          if (path === "/api/providers") return { providers: [] };
          if (path === "/api/providers?sync=1") return { providers: synced };
          if (path === "/api/providers/keys") return { keys: [] };
          if (path === "/api/conversations") return { conversations: [] };
          return {};
        });
        useAppStore.setState({
          selectedProvider: "puter",
          selectedModel: "auto",
          activeConversationId: null,
          providers: [],
          providerKeys: [],
        });

        await useAppStore.getState().hydrate();
        await vi.waitFor(() => {
          expect(useAppStore.getState().selectedProvider).toBe("ollama");
        });
        expect(useAppStore.getState().selectedModel).toBe("auto");
        expect(useAppStore.getState().providers).toEqual(synced);
      });
    });

    it("does not auto-switch after the user changes the boot provider or model while sync is in flight", async () => {
      await withMockLocalStorage(async () => {
        let resolveSync!: (value: { providers: unknown[] }) => void;
        const syncRequest = new Promise<{ providers: unknown[] }>((resolve) => {
          resolveSync = resolve;
        });
        let markSyncStarted!: () => void;
        const syncStarted = new Promise<void>((resolve) => {
          markSyncStarted = resolve;
        });
        const synced = [
          { id: "puter", name: "Puter", description: "", requiresKey: true, models: [] },
          {
            id: "ollama",
            name: "Ollama",
            description: "",
            requiresKey: false,
            models: [{ id: "llama3.2", name: "llama3.2" }],
          },
        ];
        mockApiGet.mockImplementation(async (path: string) => {
          if (path === "/api/auth/me") {
            return { user: { id: "desktop-user", email: "desktop@hermos.local", role: "admin", provider: "local" } };
          }
          if (path === "/api/providers") return { providers: [] };
          if (path === "/api/providers?sync=1") {
            markSyncStarted();
            return syncRequest;
          }
          if (path === "/api/providers/keys") return { keys: [] };
          if (path === "/api/conversations") return { conversations: [] };
          return {};
        });
        useAppStore.setState({
          selectedProvider: "puter",
          selectedModel: "auto",
          activeConversationId: null,
          providers: [],
          providerKeys: [],
        });

        await useAppStore.getState().hydrate();
        await syncStarted;
        useAppStore.getState().setSelectedProvider("openai");
        useAppStore.getState().setSelectedModel("gpt-4o");

        resolveSync({ providers: synced });
        await vi.waitFor(() => {
          expect(useAppStore.getState().providers).toEqual(synced);
        });
        expect(useAppStore.getState().selectedProvider).toBe("openai");
        expect(useAppStore.getState().selectedModel).toBe("gpt-4o");
      });
    });

    it("prevents an older slow selectConversation workspace switch from clobbering a newer selection", async () => {
      let resolveSwitch!: (v: unknown) => void;
      const slowSwitch = new Promise((r) => { resolveSwitch = r; });
      mockApiPost.mockImplementationOnce(() => slowSwitch);
      mockApiGet.mockResolvedValue({ conversation: { id: "conv-fast", messages: [] } });

      useAppStore.setState({
        selectedProjectId: "ws-1",
        workspaces: [
          { id: "ws-1", name: "W1", isActive: true },
          { id: "ws-2", name: "W2", isActive: false },
        ],
        conversations: [
          { id: "conv-slow", title: "Slow", workspaceId: "ws-2", provider: "openai", model: "gpt-4o", systemPrompt: null, mode: "agent", pinned: false, createdAt: "", updatedAt: "" },
          { id: "conv-fast", title: "Fast", workspaceId: "ws-1", provider: "openai", model: "gpt-4o", systemPrompt: null, mode: "agent", pinned: false, createdAt: "", updatedAt: "" },
        ],
      });

      const slowPromise = useAppStore.getState().selectConversation("conv-slow");
      const fastPromise = useAppStore.getState().selectConversation("conv-fast");
      await fastPromise;
      expect(useAppStore.getState().activeConversationId).toBe("conv-fast");

      resolveSwitch({ workspace: { id: "ws-2", name: "W2", isActive: true } });
      await slowPromise;
      expect(useAppStore.getState().activeConversationId).toBe("conv-fast");
    });

    it("persists queued messages across hydrate() and supports edit/cancel/markQueuedAnswered", async () => {
      await withMockLocalStorage(async (storageMap) => {
        const cid = "conv-queue-persist";
        useAppStore.setState({
          activeConversationId: cid,
          messages: [],
          messagesByConversation: { [cid]: [] },
          queuedMessagesByConversation: {},
        });
        mockApiPost.mockResolvedValueOnce({ queued: true });
        mockApiPatch.mockResolvedValueOnce({ updated: true });
        mockApiDelete.mockResolvedValueOnce({ cancelled: true });

        const ok = await useAppStore.getState().queueUserMessage(cid, "Queued item");
        expect(ok).toBe(true);
        const qId = useAppStore.getState().queuedMessagesByConversation[cid]?.[0]?.id;
        expect(qId).toBeDefined();
        expect(storageMap.get("hermos:queued-messages")).toContain("Queued item");

        // Edit queued item
        const edited = await useAppStore.getState().editQueuedMessage(cid, qId!, "Edited queued item");
        expect(edited).toBe(true);
        expect(useAppStore.getState().messages.find((m) => m.id === qId)?.content).toBe("Edited queued item");

        // Simulate reload via hydrate()
        useAppStore.setState({ queuedMessagesByConversation: {} });
        mockApiGet.mockImplementation(async (path: string) => {
          if (path === "/api/auth/me") return { user: { id: "desktop-user", email: "desktop@hermos.local", role: "admin", provider: "local" } };
          if (path === "/api/providers") return { providers: [] };
          if (path === "/api/conversations") return { conversations: [] };
          return {};
        });
        await useAppStore.getState().hydrate();
        expect(useAppStore.getState().queuedMessagesByConversation[cid]?.[0]?.text).toBe("Edited queued item");

        // Cancel queued item
        const cancelled = await useAppStore.getState().cancelQueuedMessage(cid, qId!);
        expect(cancelled).toBe(true);
        expect(useAppStore.getState().queuedMessagesByConversation[cid]).toBeUndefined();
      });
    });
  });

  it("resetThinking removes only a trailing thinking segment and preserves earlier iterations", () => {
    const cid = "conv-reset-think";
    const msg: MessageDTO = {
      id: "msg-a1",
      role: "assistant",
      content: "",
      thinking: "Step 1 reasoning\n\nStep 2 failed",
      createdAt: new Date().toISOString(),
      segments: [
        { kind: "thinking", id: "s1", content: "Step 1 reasoning" },
        { kind: "tool_call", id: "s2", toolCallId: "tc-1" },
        { kind: "thinking", id: "s3", content: "Step 2 failed" },
      ],
    };
    useAppStore.setState({
      activeConversationId: cid,
      messages: [msg],
      messagesByConversation: { [cid]: [msg] },
    });

    useAppStore.getState().resetThinking("msg-a1", cid);
    const updated = useAppStore.getState().messages[0];
    expect(updated.segments).toHaveLength(2);
    expect(updated.thinking).toBe("Step 1 reasoning");
  });
});
