// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  subscribeHubBrowser,
  subscribeHubWatch,
  subscribeHubSubagentPermissions,
  subscribeHubSubagents,
  subscribeHubTodos,
  getActiveHubUrl,
} from "./events-hub";
import { __resetInstanceToken } from "./instance-token";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

class MockEventSource {
  static instances: MockEventSource[] = [];
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;

  url: string;
  readyState = MockEventSource.CONNECTING;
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

  open(): void {
    this.readyState = MockEventSource.OPEN;
    this.onopen?.();
  }

  close(): void {
    this.closed = true;
    this.readyState = MockEventSource.CLOSED;
  }
}

describe("events-hub", () => {
  const origEventSource = globalThis.EventSource;

  beforeEach(() => {
    MockEventSource.instances = [];
    __resetInstanceToken();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    vi.stubGlobal("EventSource", MockEventSource);
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    __resetInstanceToken();
    globalThis.EventSource = origEventSource;
    vi.unstubAllGlobals();
  });

  it("multiplexes all 5 background channels onto a single EventSource", async () => {
    const onBrowser = vi.fn();
    const onWatch = vi.fn();
    const onPerm = vi.fn();
    const onSubSnapshot = vi.fn();
    const onTodosSnapshot = vi.fn();

    const u1 = subscribeHubBrowser(onBrowser);
    const u2 = subscribeHubWatch(onWatch);
    const u3 = subscribeHubSubagentPermissions(onPerm);
    const u4 = subscribeHubSubagents("conv-hub-1", { onSnapshot: onSubSnapshot });
    const u5 = subscribeHubTodos("conv-hub-1", { onSnapshot: onTodosSnapshot });

    await Promise.resolve();

    expect(MockEventSource.instances).toHaveLength(1);
    const es = MockEventSource.instances[0];
    expect(getActiveHubUrl()).toContain("channels=browser%2Cwatch%2CsubagentPermissions%2Csubagents%2Ctodos");
    expect(getActiveHubUrl()).toContain("conversationIds=conv-hub-1");

    es.open();
    es.emit("browser", { type: "change", url: "http://127.0.0.1:4173" });
    es.emit("watch", { path: "src/index.ts", event: "change", timestamp: 1 });
    es.emit("subagent_permission", { sessionId: "sa-1", conversationId: "conv-hub-1" });
    es.emit("subagents_snapshot", { conversationId: "conv-hub-1", subagents: [{ id: "sa-1" }] });
    es.emit("todos_snapshot", { conversationId: "conv-hub-1", todos: [{ id: "t-1", content: "Check", status: "pending", priority: "low" }] });

    expect(onBrowser).toHaveBeenCalledTimes(1);
    expect(onWatch).toHaveBeenCalledTimes(1);
    expect(onPerm).toHaveBeenCalledTimes(1);
    expect(onSubSnapshot).toHaveBeenCalledWith([{ id: "sa-1" }]);
    expect(onTodosSnapshot).toHaveBeenCalledWith([{ id: "t-1", content: "Check", status: "pending", priority: "low" }]);

    u1();
    u2();
    u3();
    u4();
    u5();
    await Promise.resolve();

    expect(es.closed).toBe(true);
    expect(getActiveHubUrl()).toBeNull();
  });

  it("awaits the desktop instance token before opening the stream", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    vi.mocked(invoke).mockResolvedValue("tok-hub");
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    const unsub = subscribeHubBrowser(vi.fn());
    await Promise.resolve();
    expect(MockEventSource.instances).toHaveLength(0);

    await vi.waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    expect(MockEventSource.instances[0].url).toContain("hermosInstanceToken=tok-hub");
    expect(getActiveHubUrl()).not.toContain("hermosInstanceToken=");

    unsub();
    await Promise.resolve();
    expect(MockEventSource.instances[0].closed).toBe(true);
  });

  it("drops a pending token await when the last subscriber leaves", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    let resolveToken!: (value: string) => void;
    vi.mocked(invoke).mockImplementationOnce(
      () => new Promise((resolve) => { resolveToken = resolve; }),
    );
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    const unsub = subscribeHubBrowser(vi.fn());
    await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
    unsub();
    resolveToken("late-token");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(MockEventSource.instances).toHaveLength(0);
  });

  it("notifies todo listeners on connect, disconnect, reconnect, and late subscribe", async () => {
    vi.useFakeTimers();
    try {
      const onStatus = vi.fn();
      const onError = vi.fn();
      const unsub = subscribeHubTodos("conv-hub-todo", { onStatus, onError });
      await Promise.resolve();

      expect(MockEventSource.instances).toHaveLength(1);
      const first = MockEventSource.instances[0];
      first.open();
      expect(onStatus).toHaveBeenLastCalledWith(true);

      first.onerror?.();
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onStatus).toHaveBeenLastCalledWith(false);

      vi.advanceTimersByTime(2_000);
      expect(MockEventSource.instances).toHaveLength(2);
      const second = MockEventSource.instances[1];
      second.open();
      expect(onStatus).toHaveBeenLastCalledWith(true);

      const lateStatus = vi.fn();
      const unsubLate = subscribeHubTodos("conv-hub-todo", { onStatus: lateStatus });
      expect(lateStatus).toHaveBeenCalledWith(true);

      unsubLate();
      unsub();
      await Promise.resolve();
    } finally {
      vi.useRealTimers();
    }
  });
});
