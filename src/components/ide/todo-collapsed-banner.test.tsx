// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, waitFor } from "@testing-library/react";
import { TodoCollapsedBanner } from "./todo-collapsed-banner";
import { useAppStore } from "@/stores/app-store";

describe("TodoCollapsedBanner", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    useAppStore.setState({
      language: "en",
      activeTodosByConversation: {},
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("does not open /api/todos/stream for pending or null conversation IDs", () => {
    render(<TodoCollapsedBanner conversationId="pending-12345" />);
    render(<TodoCollapsedBanner conversationId={null} />);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("subscribes to /api/todos/stream for persisted conversation IDs", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
    });

    render(<TodoCollapsedBanner conversationId="conv-persisted-1" />);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "/api/todos/stream?conversationId=conv-persisted-1",
    );
  });
});
