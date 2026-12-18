// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { subscribeWatch } from "./watch-client";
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
  onmessage: ((ev: MessageEvent<string>) => void) | null = null;
  closed = false;

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  close(): void {
    this.closed = true;
    this.readyState = MockEventSource.CLOSED;
  }
}

describe("watch-client", () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    __resetInstanceToken();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    vi.stubGlobal("EventSource", MockEventSource);
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    __resetInstanceToken();
    vi.unstubAllGlobals();
  });

  it("connects synchronously outside desktop", () => {
    const unsub = subscribeWatch("/api/workspace/watch?folder=x", () => {});
    expect(MockEventSource.instances).toHaveLength(1);
    expect(MockEventSource.instances[0].url).toBe("/api/workspace/watch?folder=x");
    unsub();
    expect(MockEventSource.instances[0].closed).toBe(true);
  });

  it("awaits the desktop instance token before opening the stream", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    vi.mocked(invoke).mockResolvedValue("tok-watch");
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    const unsub = subscribeWatch("/api/workspace/watch?folder=x", () => {});
    expect(MockEventSource.instances).toHaveLength(0);

    await vi.waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    expect(MockEventSource.instances[0].url).toBe(
      "/api/workspace/watch?folder=x&hermosInstanceToken=tok-watch",
    );
    unsub();
  });

  it("drops a pending token await after unsubscribe", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    let resolveToken!: (value: string) => void;
    vi.mocked(invoke).mockImplementationOnce(
      () => new Promise((resolve) => { resolveToken = resolve; }),
    );
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    const unsub = subscribeWatch("/api/workspace/watch?folder=x", () => {});
    await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
    unsub();
    resolveToken("late-token");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(MockEventSource.instances).toHaveLength(0);
  });
});
