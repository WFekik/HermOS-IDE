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
    expect(enqueueUserTurn(userId, convId, "m1")).toBe(true);
    expect(enqueueUserTurn(userId, convId, "m1")).toBe(true);
    expect(enqueueUserTurn(userId, convId, "m2")).toBe(true);
    expect(enqueueUserTurn(userId, convId, "m3")).toBe(true);

    expect(hasQueuedUserTurn(userId, convId, "m1")).toBe(true);
    expect(hasQueuedUserTurn(userId, convId, "m2")).toBe(true);
    expect(removeQueuedUserTurn(userId, convId, "m2")).toBe(true);
    expect(removeQueuedUserTurn(userId, convId, "m2")).toBe(false);
    expect(hasQueuedUserTurn(userId, convId, "m2")).toBe(false);

    expect(takeQueuedUserTurns(userId, convId)).toEqual(["m1", "m3"]);
    expect(takeQueuedUserTurns(userId, convId)).toEqual([]);
  });

  it("refuses the 21st turn instead of silently dropping the oldest (MAX_QUEUED_USER_TURNS)", () => {
    for (let i = 0; i < 20; i++) {
      expect(enqueueUserTurn(userId, convId, `m${i}`)).toBe(true);
    }
    expect(enqueueUserTurn(userId, convId, "overflow")).toBe(false);
    // The refused id must NOT be recorded, and the 20 accepted ids survive.
    expect(hasQueuedUserTurn(userId, convId, "overflow")).toBe(false);
    expect(hasQueuedUserTurn(userId, convId, "m0")).toBe(true);
    expect(takeQueuedUserTurns(userId, convId)).toHaveLength(20);
  });
});
