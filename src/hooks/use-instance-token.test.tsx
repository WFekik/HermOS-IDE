// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, act, cleanup } from "@testing-library/react";
import { useInstanceToken } from "./use-instance-token";
import { getInstanceToken, __resetInstanceToken } from "@/lib/instance-token";

const mockInvoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

function TokenProbe() {
  const token = useInstanceToken();
  return <span data-testid="token">{token ?? "none"}</span>;
}

afterEach(() => {
  cleanup();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  mockInvoke.mockReset();
  __resetInstanceToken();
});

describe("useInstanceToken", () => {
  it("re-renders when the desktop token resolves", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    mockInvoke.mockResolvedValue("hook-token");
    render(<TokenProbe />);

    expect(screen.getByTestId("token").textContent).toBe("none");
    await act(async () => {
      await getInstanceToken();
    });
    expect(screen.getByTestId("token").textContent).toBe("hook-token");
  });

  it("stays null outside desktop", async () => {
    render(<TokenProbe />);
    await act(async () => {
      await getInstanceToken();
    });
    expect(screen.getByTestId("token").textContent).toBe("none");
  });
});
