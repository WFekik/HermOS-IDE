// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, waitFor, act } from "@testing-library/react";
import { TodoCollapsedBanner } from "./todo-collapsed-banner";
import { useAppStore } from "@/stores/app-store";

class MockEventSource {
  static instances: MockEventSource[] = [];
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;

  url: string;
  readyState = MockEventSource.OPEN;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  listeners = new Map<string, Set<(ev: MessageEvent<string>) => void>>();
  closed = false;

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, cb: (ev: MessageEvent<string>) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(cb);
    this.listeners.set(type, set);
  }

  emit(type: string, data: unknown): void {
    const ev = { data: JSON.stringify(data) } as MessageEvent<string>;
    for (const cb of this.listeners.get(type) ?? []) cb(ev);
  }

  close(): void {
    this.closed = true;
    this.readyState = MockEventSource.CLOSED;
  }
}

describe("TodoCollapsedBanner", () => {
  const origEventSource = globalThis.EventSource;

  beforeEach(() => {
    MockEventSource.instances = [];
    vi.stubGlobal("EventSource", MockEventSource);
    useAppStore.setState({
      language: "en",
      activeTodosByConversation: {},
    });
  });

  afterEach(() => {
    cleanup();
    globalThis.EventSource = origEventSource;
    vi.unstubAllGlobals();
  });

  it("does not open /api/events for pending or null conversation IDs", async () => {
    render(<TodoCollapsedBanner conversationId="pending-12345" />);
    render(<TodoCollapsedBanner conversationId={null} />);
    await Promise.resolve();

    expect(MockEventSource.instances).toHaveLength(0);
  });

  it("subscribes via /api/events for persisted conversation IDs and renders snapshots", async () => {
    const view = render(<TodoCollapsedBanner conversationId="conv-persisted-1" />);

    await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(1);
    });
    const es = MockEventSource.instances[0];
    expect(es.url).toBe("/api/events?channels=todos&conversationIds=conv-persisted-1");

    act(() => {
      es.emit("todos_snapshot", {
        conversationId: "conv-persisted-1",
        todos: [{ id: "t-1", content: "Verify hub", status: "in_progress", priority: "high" }],
      });
    });

    expect(view.container.textContent).toContain("0/1 done");
    const toggle = view.container.querySelector("button");
    expect(toggle).not.toBeNull();
    act(() => {
      toggle?.click();
    });
    expect(view.container.textContent).toContain("Verify hub");
  });

  it("clears the reconnect warning when the hub reconnects", async () => {
    vi.useFakeTimers();
    try {
      const view = render(<TodoCollapsedBanner conversationId="conv-reconnect" />);
      await act(async () => {
        await Promise.resolve();
      });
      expect(MockEventSource.instances).toHaveLength(1);
      const first = MockEventSource.instances[0];

      await act(async () => {
        first.emit("todos_snapshot", {
          conversationId: "conv-reconnect",
          todos: [{ id: "t-1", content: "Reconnect", status: "in_progress", priority: "high" }],
        });
        await Promise.resolve();
      });
      const toggle = view.container.querySelector("button");
      if (toggle?.getAttribute("aria-expanded") !== "true") {
        act(() => {
          toggle?.click();
        });
      }
      expect(view.container.textContent).toContain("Reconnect");

      act(() => {
        first.onerror?.();
      });
      expect(view.container.textContent).toContain("Live task updates unavailable");

      await act(async () => {
        vi.advanceTimersByTime(2_000);
      });
      expect(MockEventSource.instances).toHaveLength(2);
      act(() => {
        MockEventSource.instances[1].onopen?.();
      });
      expect(view.container.textContent).not.toContain("Live task updates unavailable");
    } finally {
      vi.useRealTimers();
    }
  });
});
