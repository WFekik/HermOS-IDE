// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import GlobalError from "./global-error";

describe("GlobalError", () => {
  const originalLocation = window.location;
  let reloadMock: ReturnType<typeof vi.fn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    reloadMock = vi.fn();
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...originalLocation, reload: reloadMock },
    });
  });

  afterEach(() => {
    cleanup();
    errorSpy.mockRestore();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: originalLocation,
    });
  });

  it("renders error UI and digest when provided, and logs the error", () => {
    const err = Object.assign(new Error("Boom"), { digest: "digest-abc123" });
    render(<GlobalError error={err} reset={vi.fn()} />);

    expect(screen.getByRole("heading", { name: "Something went wrong" })).toBeTruthy();
    expect(screen.getByText("Error digest: digest-abc123")).toBeTruthy();
    expect(errorSpy).toHaveBeenCalledWith("[Global Error Boundary]:", err);
  });

  it("omits error digest when absent", () => {
    render(<GlobalError error={new Error("Plain failure")} reset={vi.fn()} />);
    expect(screen.queryByText(/Error digest:/)).toBeNull();
  });

  it("prefers retry over reset and falls back to reload after 3 attempts", () => {
    const retry = vi.fn();
    const reset = vi.fn();
    render(<GlobalError error={new Error("Crash")} retry={retry} reset={reset} />);

    const tryAgain = screen.getByRole("button", { name: "Try again" });
    fireEvent.click(tryAgain);
    fireEvent.click(tryAgain);
    fireEvent.click(tryAgain);
    expect(retry).toHaveBeenCalledTimes(3);
    expect(reset).not.toHaveBeenCalled();
    expect(reloadMock).not.toHaveBeenCalled();

    fireEvent.click(tryAgain);
    expect(retry).toHaveBeenCalledTimes(3);
    expect(reloadMock).toHaveBeenCalledTimes(1);
  });

  it("reloads immediately when no recovery callback exists or when clicking Reload application", () => {
    render(<GlobalError error="unknown" />);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(reloadMock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Reload application" }));
    expect(reloadMock).toHaveBeenCalledTimes(2);
  });
});
