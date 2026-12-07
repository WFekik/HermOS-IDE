import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  subscribeSubagentStream,
  getActiveSubagentStreamCount,
} from "./subagent-stream-client";

class MockEventSource {
  static instances: MockEventSource[] = [];
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;

  url: string;
  readyState = MockEventSource.CONNECTING;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  listeners = new Map<string, Set<(ev: MessageEvent) => void>>();
  closed = false;

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, cb: (ev: MessageEvent) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }

  emit(type: string, data: unknown) {
    const ev = { data: JSON.stringify(data) } as MessageEvent;
    for (const cb of this.listeners.get(type) ?? []) {
      cb(ev);
    }
  }

  open() {
    this.readyState = MockEventSource.OPEN;
    this.onopen?.();
  }

  close() {
    this.closed = true;
    this.readyState = MockEventSource.CLOSED;
  }
}

describe("subagent-stream-client", () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    (globalThis as unknown as { window?: unknown }).window = globalThis;
    (globalThis as unknown as { EventSource?: unknown }).EventSource = MockEventSource;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("multiplexes multiple subscribers onto a single EventSource per conversationId and closes on last unsubscribe", async () => {
    const s1Update = vi.fn();
    const s2Partial = vi.fn();
    const s3Wake = vi.fn();
    const s2Snapshot = vi.fn();

    const unsub1 = subscribeSubagentStream("conv-1", { onUpdate: s1Update });
    await Promise.resolve();
    expect(MockEventSource.instances).toHaveLength(1);
    expect(getActiveSubagentStreamCount()).toBe(1);

    const es = MockEventSource.instances[0];
    es.open();
    es.emit("subagents_snapshot", { conversationId: "conv-1", subagents: [{ id: "sa-1", status: "running" }] });

    const unsub2 = subscribeSubagentStream("conv-1", {
      onSnapshot: s2Snapshot,
      onPartial: s2Partial,
    });
    const unsub3 = subscribeSubagentStream("conv-1", { onWake: s3Wake });
    await Promise.resolve();

    expect(MockEventSource.instances).toHaveLength(1);
    expect(s2Snapshot).toHaveBeenCalledTimes(1);

    es.emit("subagents_update", { conversationId: "conv-1", subagents: [{ id: "sa-1", status: "completed" }] });
    es.emit("subagents_partial", {
      conversationId: "conv-1",
      sessionId: "sa-1",
      partial: { content: "hi", toolCalls: [{ id: "t1", name: "read_file", status: "running" }] },
    });
    es.emit("subagents_wake", { conversationId: "conv-1", delivered: true });

    expect(s1Update).toHaveBeenCalledTimes(1);
    expect(s2Partial).toHaveBeenCalledWith("sa-1", {
      content: "hi",
      toolCalls: [{ id: "t1", name: "read_file", status: "running" }],
    });
    expect(s3Wake).toHaveBeenCalledWith({ delivered: true });

    unsub1();
    await Promise.resolve();
    expect(es.closed).toBe(false);
    unsub2();
    await Promise.resolve();
    expect(es.closed).toBe(false);
    unsub3();
    await Promise.resolve();
    expect(es.closed).toBe(true);
    expect(getActiveSubagentStreamCount()).toBe(0);
  });

  it("replays cached partial to late subscribers and reconnects with backoff on error", async () => {
    vi.useFakeTimers();
    const unsub1 = subscribeSubagentStream("conv-reconnect", {});
    await Promise.resolve();
    const es1 = MockEventSource.instances[0];
    es1.open();
    es1.emit("subagents_partial", {
      conversationId: "conv-reconnect",
      sessionId: "sa-1",
      partial: { content: "streaming..." },
    });

    const latePartial = vi.fn();
    const unsub2 = subscribeSubagentStream("conv-reconnect", { onPartial: latePartial });
    await Promise.resolve();
    expect(latePartial).toHaveBeenCalledWith("sa-1", { content: "streaming..." });

    // Trigger error — closes socket and schedules backoff reconnect
    es1.onerror?.();
    expect(es1.closed).toBe(true);
    expect(MockEventSource.instances).toHaveLength(1);

    vi.advanceTimersByTime(1500);
    expect(MockEventSource.instances).toHaveLength(2);

    unsub1();
    unsub2();
    await Promise.resolve();
    vi.useRealTimers();
  });
});
