import { describe, it, expect, beforeEach } from "vitest";
import {
  getIntegrationsVersion,
  bumpIntegrationsVersion,
  resetIntegrationsVersionsForTest,
} from "./integrations-cache";

describe("integrations-cache", () => {
  beforeEach(() => {
    resetIntegrationsVersionsForTest();
  });

  it("starts at 0 and increments monotonically per user", () => {
    expect(getIntegrationsVersion("u1")).toBe(0);
    expect(getIntegrationsVersion("u2")).toBe(0);

    expect(bumpIntegrationsVersion("u1")).toBe(1);
    expect(getIntegrationsVersion("u1")).toBe(1);
    expect(getIntegrationsVersion("u2")).toBe(0);

    expect(bumpIntegrationsVersion("u1")).toBe(2);
    expect(getIntegrationsVersion("u1")).toBe(2);
  });

  it("propagates global '*' bumps to all users", () => {
    bumpIntegrationsVersion("u1");
    expect(getIntegrationsVersion("u1")).toBe(1);
    expect(getIntegrationsVersion("u2")).toBe(0);

    bumpIntegrationsVersion("*");
    expect(getIntegrationsVersion("u1")).toBe(2);
    expect(getIntegrationsVersion("u2")).toBe(1);
  });

  it("handles empty userId gracefully", () => {
    expect(getIntegrationsVersion("")).toBe(0);
    expect(bumpIntegrationsVersion("")).toBe(1);
    expect(getIntegrationsVersion("u1")).toBe(1);
  });
});
