import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/api-client", () => ({
  apiGet: vi.fn(),
}));

import { apiGet } from "@/lib/api-client";
import { pollBackgroundRun, probeServerRun } from "./run-reattach";

const mockGet = vi.mocked(apiGet);

describe("run-reattach", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockGet.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("probeServerRun distinguishes running, idle, and unreachable servers", async () => {
    mockGet.mockResolvedValueOnce({ conversation: { isAgentRunning: true } } as never);
    await expect(probeServerRun("conv-1")).resolves.toBe("running");

    mockGet.mockResolvedValueOnce({ conversation: { isAgentRunning: false } } as never);
    await expect(probeServerRun("conv-1")).resolves.toBe("idle");

    // A malformed payload is not proof the run ended.
    mockGet.mockResolvedValueOnce({} as never);
    await expect(probeServerRun("conv-1")).resolves.toBe("unreachable");

    // A conversation object without a boolean flag is also malformed.
    mockGet.mockResolvedValueOnce({ conversation: {} } as never);
    await expect(probeServerRun("conv-1")).resolves.toBe("unreachable");

    // A transient fetch failure must never look like an idle run.
    mockGet.mockRejectedValueOnce(new Error("fetch failed"));
    await expect(probeServerRun("conv-1")).resolves.toBe("unreachable");

    expect(mockGet.mock.calls[0][0]).toBe("/api/conversations/conv-1");
    // Probe asks for a single message — never the full transcript.
    expect(mockGet.mock.calls[0][1]).toEqual({ query: { take: 1 } });
  });

  it("polls immediately, then ticks until the run settles exactly once", async () => {
    const onTick = vi.fn();
    const onSettled = vi.fn();
    mockGet.mockResolvedValue({ conversation: { isAgentRunning: true } } as never);

    const handle = pollBackgroundRun("conv-2", { intervalMs: 1_000, onTick, onSettled });

    // The first probe runs immediately so a dropped socket at the end of a
    // run does not keep the composer busy for a full interval.
    await vi.advanceTimersByTimeAsync(0);
    expect(onTick).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(3_500);
    expect(onTick).toHaveBeenCalledTimes(4);
    expect(onSettled).not.toHaveBeenCalled();

    mockGet.mockResolvedValue({ conversation: { isAgentRunning: false } } as never);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(onSettled).toHaveBeenCalledTimes(1);

    // Settled polls stop ticking entirely.
    const ticksAfterSettle = onTick.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onTick).toHaveBeenCalledTimes(ticksAfterSettle);

    handle.stop();
  });

  it("reports a lost run only after consecutive unreachable probes, resetting on success", async () => {
    const onTick = vi.fn();
    const onSettled = vi.fn();
    const onLost = vi.fn();
    mockGet.mockRejectedValueOnce(new Error("offline"));
    mockGet.mockRejectedValueOnce(new Error("offline"));
    mockGet.mockResolvedValueOnce({ conversation: { isAgentRunning: true } } as never);

    const handle = pollBackgroundRun("conv-4", {
      intervalMs: 1_000,
      maxUnreachablePolls: 3,
      onTick,
      onSettled,
      onLost,
    });

    await vi.advanceTimersByTimeAsync(2_500);
    // Two failures then a success must not exhaust the tolerance.
    expect(onLost).not.toHaveBeenCalled();
    expect(onTick).toHaveBeenCalledTimes(1);

    mockGet.mockRejectedValueOnce(new Error("offline"));
    mockGet.mockRejectedValueOnce(new Error("offline"));
    mockGet.mockRejectedValueOnce(new Error("offline"));
    await vi.advanceTimersByTimeAsync(3_500);
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(onLost).toHaveBeenCalledWith("unreachable");
    expect(onSettled).not.toHaveBeenCalled();

    handle.stop();
  });

  it("absolute cap fires onTimeout (never onSettled) while still running", async () => {
    const onSettled = vi.fn();
    const onTimeout = vi.fn();
    mockGet.mockResolvedValue({ conversation: { isAgentRunning: true } } as never);

    const handle = pollBackgroundRun("conv-5", {
      intervalMs: 1_000,
      maxDurationMs: 60_000,
      absoluteMaxDurationMs: 5_000,
      onSettled,
      onTimeout,
    });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onSettled).not.toHaveBeenCalled();

    handle.stop();
  });

  it("idle deadline slides on every running probe (long runs never force-settle)", async () => {
    const onSettled = vi.fn();
    const onTimeout = vi.fn();
    mockGet.mockResolvedValue({ conversation: { isAgentRunning: true } } as never);

    const handle = pollBackgroundRun("conv-6", {
      intervalMs: 1_000,
      maxDurationMs: 3_000,
      absoluteMaxDurationMs: 60_000,
      onSettled,
      onTimeout,
    });

    // 8s of continuous "running" probes — past the 3s idle deadline twice.
    await vi.advanceTimersByTimeAsync(8_000);
    expect(onSettled).not.toHaveBeenCalled();
    expect(onTimeout).not.toHaveBeenCalled();

    mockGet.mockResolvedValue({ conversation: { isAgentRunning: false } } as never);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(onSettled).toHaveBeenCalledTimes(1);

    handle.stop();
  });

  it("skips overlapping ticks while a probe is in flight", async () => {
    let releaseProbe: ((v: never) => void) | null = null;
    mockGet.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseProbe = resolve as never;
        }),
    );

    const handle = pollBackgroundRun("conv-7", { intervalMs: 1_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    // Only the immediate first probe started; interval ticks were skipped.
    expect(mockGet).toHaveBeenCalledTimes(1);

    (releaseProbe as ((v: never) => void) | null)?.({ conversation: { isAgentRunning: false } } as never);
    await vi.advanceTimersByTimeAsync(0);
    handle.stop();
  });

  it("stop() prevents any further ticks or settlement", async () => {
    const onTick = vi.fn();
    const onSettled = vi.fn();
    mockGet.mockResolvedValue({ conversation: { isAgentRunning: true } } as never);

    const handle = pollBackgroundRun("conv-3", { intervalMs: 1_000, onTick, onSettled });
    await vi.advanceTimersByTimeAsync(1_500);
    const ticksBeforeStop = onTick.mock.calls.length;
    handle.stop();

    mockGet.mockResolvedValue({ conversation: { isAgentRunning: false } } as never);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onTick).toHaveBeenCalledTimes(ticksBeforeStop);
    expect(onSettled).not.toHaveBeenCalled();
  });
});
