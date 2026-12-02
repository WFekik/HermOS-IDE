import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  withRateLimit: vi.fn(),
  sendBrowserInput: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  requireUser: () => mocks.requireUser(),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: (...args: unknown[]) => mocks.withRateLimit(...args),
}));

vi.mock("@/lib/browser-stream", () => ({
  sendBrowserInput: (...args: unknown[]) => mocks.sendBrowserInput(...args),
}));

import { POST } from "./route";

describe("POST /api/browser/input", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "u1", role: "user" });
    mocks.withRateLimit.mockResolvedValue(null);
    mocks.sendBrowserInput.mockResolvedValue({ ok: true });
  });

  it("forwards Backspace and Delete keyboard events including virtual key code metadata", async () => {
    const res = await POST(
      new NextRequest("http://127.0.0.1:3000/api/browser/input", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "input_keyboard",
          eventType: "keyDown",
          key: "Backspace",
          code: "Backspace",
          windowsVirtualKeyCode: 8,
          nativeVirtualKeyCode: 8,
          modifiers: 0,
          autoRepeat: true,
          isKeypad: false,
          location: 0,
          sessionKey: "tab-google",
        }),
      }),
    );

    expect(res.status).toBe(200);
    expect(mocks.sendBrowserInput).toHaveBeenCalledWith(
      "u1:tab-google",
      expect.objectContaining({
        type: "input_keyboard",
        eventType: "keyDown",
        key: "Backspace",
        code: "Backspace",
        windowsVirtualKeyCode: 8,
        nativeVirtualKeyCode: 8,
        autoRepeat: true,
        isKeypad: false,
        location: 0,
      }),
    );
  });

  it("rejects out-of-range location values with 400", async () => {
    const res = await POST(
      new NextRequest("http://127.0.0.1:3000/api/browser/input", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "input_keyboard",
          eventType: "keyDown",
          key: "Delete",
          location: 9,
        }),
      }),
    );
    expect(res.status).toBe(400);
  });
});
