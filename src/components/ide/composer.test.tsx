// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { Composer } from "./composer";
import { useAppStore } from "@/stores/app-store";

vi.mock("@/hooks/use-chat-stream", () => ({
  useChatStreamActions: () => ({
    stream: vi.fn(),
    regenerate: vi.fn(),
    stop: vi.fn(),
  }),
}));

vi.mock("@/components/ide/model-selector", () => ({
  ModelSelector: () => <div data-testid="model-selector" />,
}));

vi.mock("@/components/ide/project-selector", () => ({
  ProjectSelector: () => <div data-testid="project-selector" />,
}));

vi.mock("@/components/ide/todo-collapsed-banner", () => ({
  TodoCollapsedBanner: () => null,
}));

vi.mock("@/components/ide/mention-autocomplete", () => ({
  MentionAutocomplete: () => null,
  detectTrigger: () => null,
}));

afterEach(cleanup);

describe("Composer", () => {
  beforeEach(() => {
    useAppStore.setState({
      language: "en",
      activeConversationId: "conv-1",
      streamingStateByConversation: {},
      composerMode: "agent",
      composerDraft: "",
      editingMessageId: null,
      messages: [],
      mcpServers: [
        {
          id: "mcp-1",
          name: "github",
          transport: "stdio",
          status: "connected",
          tools: [{ name: "create_issue", description: "Create issue" }],
        } as never,
      ],
      plugins: [
        {
          id: "plg-1",
          name: "Formatter",
          type: "plugin",
          version: "1.0.0",
          createdAt: new Date().toISOString(),
          source: "local",
          enabled: true,
          manifest: { tools: [{ name: "format_repo", description: "Format" }] },
        },
      ],
      enabledTools: ["read_file", "create_issue", "format_repo"],
      providers: [],
      providerKeys: [],
      selectedProvider: "openai",
      selectedModel: "gpt-4o",
      thinkingLevel: "default",
    });
  });

  it("inserts newline + slash instead of /clear when clicking / on a non-empty line", () => {
    useAppStore.setState({ composerDraft: "Check auth" });
    render(<Composer onSend={vi.fn()} onQueue={vi.fn()} onStop={vi.fn()} />);

    const ta = screen.getByRole("textbox") as HTMLTextAreaElement;
    ta.setSelectionRange(10, 10);
    fireEvent.click(screen.getByRole("button", { name: /insert \/command/i }));

    expect(ta.value).toBe("Check auth\n/");
    expect(ta.value).not.toContain("/clear");
  });

  it("categorizes builtin, MCP, and plugin tools accurately in the tools popover", () => {
    render(<Composer onSend={vi.fn()} onQueue={vi.fn()} onStop={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /enabled tools/i }));

    expect(screen.getByText("read_file")).toBeTruthy();
    expect(screen.getByText("create_issue")).toBeTruthy();
    expect(screen.getByText("format_repo")).toBeTruthy();
    expect(screen.getByText(/^Built-in \(1\)$/i)).toBeTruthy();
    expect(screen.getByText(/^MCP \(1\)$/i)).toBeTruthy();
    expect(screen.getByText(/^Plugins \(1\)$/i)).toBeTruthy();
    expect(screen.getAllByText(/^builtin$/i).length).toBe(1);
    expect(screen.getAllByText(/^mcp$/i).length).toBe(1);
    expect(screen.getAllByText(/^plugins$/i).length).toBe(1);
  });

  it("always shows Built-in (N) header and external tools hint when no MCP or plugin tools are loaded", () => {
    useAppStore.setState({
      mcpServers: [],
      plugins: [],
      enabledTools: [],
    });
    render(<Composer onSend={vi.fn()} onQueue={vi.fn()} onStop={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /enabled tools/i }));

    expect(screen.getByText(/^Built-in \(\d+\)$/i)).toBeTruthy();
    expect(screen.getByText("Connect MCP servers or plugins to add external tools")).toBeTruthy();
  });

  it("hides Built-in (0) group header when no builtin tools are enabled", () => {
    useAppStore.setState({
      enabledTools: ["create_issue"],
    });
    render(<Composer onSend={vi.fn()} onQueue={vi.fn()} onStop={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /enabled tools/i }));

    expect(screen.queryByText(/^Built-in \(0\)$/i)).toBeNull();
    expect(screen.getByText(/^MCP \(1\)$/i)).toBeTruthy();
  });

  it("keeps empty textarea fixed at 38px despite placeholder wrapping and auto-grows only with text", () => {
    render(<Composer onSend={vi.fn()} onQueue={vi.fn()} onStop={vi.fn()} />);
    const ta = screen.getByRole("textbox") as HTMLTextAreaElement;

    Object.defineProperty(ta, "scrollHeight", {
      configurable: true,
      get: () => 120,
    });

    expect(ta.className).toContain("[field-sizing:fixed]");
    expect(ta.className).toContain("min-h-[38px]");
    expect(ta.getAttribute("rows")).toBe("1");
    expect(ta.style.height).toBe("38px");

    fireEvent.change(ta, { target: { value: "First line\nSecond line\nThird line" } });
    expect(ta.style.height).toBe("120px");

    fireEvent.change(ta, { target: { value: "" } });
    expect(ta.style.height).toBe("38px");
  });

  it("opens staged image attachment in a dedicated Media Dock tab when clicked", async () => {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:http://localhost/sample-photo");
    URL.revokeObjectURL = vi.fn();
    useAppStore.setState({ openDockTabs: [], activeDockTabId: null });

    try {
      const { container } = render(
        <Composer onSend={vi.fn()} onQueue={vi.fn()} onStop={vi.fn()} />,
      );
      const input = container.querySelector('input[type="file"]') as HTMLInputElement;
      const file = new File(["fake-jpg"], "photo.jpg", { type: "image/jpeg" });
      fireEvent.change(input, { target: { files: [file] } });

      const previewBtn = await screen.findByRole("button", { name: "photo.jpg" });
      fireEvent.click(previewBtn);

      await vi.waitFor(() => {
        const tabs = useAppStore.getState().openDockTabs;
        expect(tabs.some((t) => t.kind === "media" && t.title === "photo.jpg")).toBe(true);
      });
      cleanup();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it("displays unified browser.use mode in PermissionsButton popover", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({
        config: {
          autoAllowReadonly: true,
          rules: [
            { action: "file.write", mode: "allow" },
            { action: "command.run", mode: "deny" },
            { action: "browser.use", mode: "allow" },
          ],
        },
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    try {
      render(<Composer onSend={vi.fn()} onQueue={vi.fn()} onStop={vi.fn()} />);
      fireEvent.click(screen.getByRole("button", { name: "Permissions" }));

      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith("/api/permissions", { credentials: "include" });
      });

      const browserRow = (await screen.findByText("Browser")).closest("div");
      expect(browserRow?.textContent).toContain("Allow");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps QuestionPromptCard submittable after a failed submission in Composer", async () => {
    const resolveSpy = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    useAppStore.setState({
      activeConversationId: "conv-1",
      questionPrompt: {
        id: "q-comp-1",
        toolCallId: "tc-1",
        conversationId: "conv-1",
        questions: [{ question: "Confirm target?", options: ["Alpha", "Beta"] }],
        createdAt: Date.now(),
      },
      questionPromptsByConversation: {
        "conv-1": {
          id: "q-comp-1",
          toolCallId: "tc-1",
          conversationId: "conv-1",
          questions: [{ question: "Confirm target?", options: ["Alpha", "Beta"] }],
          createdAt: Date.now(),
        },
      },
      resolveQuestionPrompt: resolveSpy,
    });

    render(<Composer onSend={vi.fn()} onQueue={vi.fn()} onStop={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: /Alpha/ }));
    const submitBtn = screen.getByRole("button", { name: "Submit Answer" }) as HTMLButtonElement;
    fireEvent.click(submitBtn);

    await vi.waitFor(() => {
      expect(resolveSpy).toHaveBeenCalledTimes(1);
      expect(submitBtn.disabled).toBe(false);
    });

    fireEvent.click(submitBtn);
    await vi.waitFor(() => {
      expect(resolveSpy).toHaveBeenCalledTimes(2);
    });
  });

  it("prevents duplicate queue submissions while onQueue is in flight", async () => {
    let resolveQueue!: (v: boolean) => void;
    const onQueue = vi.fn(
      () => new Promise<boolean>((r) => { resolveQueue = r; }),
    );
    useAppStore.setState({
      activeConversationId: "conv-q-dedupe",
      streamingStateByConversation: {
        "conv-q-dedupe": { isStreaming: true, streamingMessageId: "asst-1" },
      },
      composerDraft: "Follow-up task",
    });

    render(<Composer onSend={vi.fn()} onQueue={onQueue} onStop={vi.fn()} />);
    const qBtn = screen.getByRole("button", { name: /^queue$/i });
    fireEvent.click(qBtn);
    fireEvent.click(qBtn);

    expect(onQueue).toHaveBeenCalledTimes(1);
    resolveQueue(true);
    await vi.waitFor(() => {
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    });
  });

  it("edits a queued message while streaming without stopping the stream", async () => {
    const editQueuedSpy = vi.fn(async () => true);
    const stopSpy = vi.fn();
    useAppStore.setState({
      activeConversationId: "conv-q-edit",
      streamingStateByConversation: {
        "conv-q-edit": { isStreaming: true, streamingMessageId: "asst-1" },
      },
      editingMessageId: "msg-q-edit",
      composerDraft: "Updated queued text",
      messages: [
        { id: "msg-q-edit", role: "user", content: "Old queued text", createdAt: new Date().toISOString() },
      ],
      queuedMessagesByConversation: {
        "conv-q-edit": [
          { id: "msg-q-edit", conversationId: "conv-q-edit", text: "Old queued text", createdAt: new Date().toISOString() },
        ],
      },
      editQueuedMessage: editQueuedSpy,
    });

    render(<Composer onSend={vi.fn()} onQueue={vi.fn()} onStop={stopSpy} />);
    fireEvent.click(screen.getByRole("button", { name: /save edit/i }));

    await vi.waitFor(() => {
      expect(editQueuedSpy).toHaveBeenCalledWith("conv-q-edit", "msg-q-edit", "Updated queued text");
    });
    expect(stopSpy).not.toHaveBeenCalled();
  });
});
