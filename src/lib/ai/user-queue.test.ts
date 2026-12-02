import { describe, it, expect, beforeEach } from "vitest";
import {
  enqueueUserTurn,
  hasQueuedUserTurn,
  removeQueuedUserTurn,
  takeQueuedUserTurns,
  clearQueuedUserTurns,
} from "./user-queue";

describe("user-queue", () => {
  const userId = "u-queue-test";
  const convId = "conv-queue-test";

  beforeEach(() => {
    clearQueuedUserTurns(userId, convId);
  });

  it("enqueues, deduplicates, checks, removes, and drains turns in FIFO order", () => {
    enqueueUserTurn(userId, convId, "m1");
    enqueueUserTurn(userId, convId, "m1");
    enqueueUserTurn(userId, convId, "m2");
    enqueueUserTurn(userId, convId, "m3");

    expect(hasQueuedUserTurn(userId, convId, "m1")).toBe(true);
    expect(hasQueuedUserTurn(userId, convId, "m2")).toBe(true);
    expect(removeQueuedUserTurn(userId, convId, "m2")).toBe(true);
    expect(removeQueuedUserTurn(userId, convId, "m2")).toBe(false);
    expect(hasQueuedUserTurn(userId, convId, "m2")).toBe(false);

    expect(takeQueuedUserTurns(userId, convId)).toEqual(["m1", "m3"]);
    expect(takeQueuedUserTurns(userId, convId)).toEqual([]);
  });
});
