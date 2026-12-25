// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, waitFor, screen, fireEvent, cleanup } from "@testing-library/react";

const mockSave = vi.fn();

vi.mock("@/lib/instance-token", () => ({
  getInstanceToken: vi.fn().mockResolvedValue(null),
  INSTANCE_TOKEN_HEADER: "x-hermos-instance-token",
}));

vi.mock("@pptx-editor.dev/react", () => ({
  PptxEditor: React.forwardRef(function MockPptxEditor(
    props: { onReady?: () => void; onChange?: () => void; colorMode?: string },
    ref: React.ForwardedRef<{ save: () => Uint8Array | null }>,
  ) {
    React.useImperativeHandle(ref, () => ({ save: mockSave }));
    React.useEffect(() => {
      props.onReady?.();
    }, [props.onReady]);
    return <div data-testid="mock-pptx-editor" data-color-mode={props.colorMode} />;
  }),
}));

vi.mock("@pptx-editor.dev/react/styles.css", () => ({}));

import { PptxNativeEditor } from "./pptx-editor";

describe("PptxNativeEditor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSave.mockReturnValue(new Uint8Array([80, 75, 3, 4, 1]));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("mounts the native PPTX editor inside hermos-pptx-shell and sends x-expected-updated-at on save", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(new Uint8Array([80, 75, 3, 4]), {
          status: 200,
          headers: { "x-updated-at": "1700000000456" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, updatedAt: 1700000001789 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const onSaved = vi.fn();
    const { container } = render(<PptxNativeEditor docPath="deck.pptx" onSaved={onSaved} />);

    await screen.findByTestId("mock-pptx-editor");
    expect(container.querySelector(".hermos-pptx-shell")).not.toBeNull();

    const saveBtn = screen.getByRole("button", { name: /^save$/i }) as HTMLButtonElement;
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const putInit = fetchMock.mock.calls[1][1] as RequestInit;
      const headers = putInit.headers as Record<string, string>;
      expect(headers["x-expected-updated-at"]).toBe("1700000000456");
      expect(headers["Content-Type"]).toBe(
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      );
      expect(onSaved).toHaveBeenCalledWith(1700000001789);
    });
  });

  it("shows conflict banner when save returns 409", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(new Uint8Array([80, 75, 3, 4]), {
          status: 200,
          headers: { "x-updated-at": "1000" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, error: "Conflict" }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    render(<PptxNativeEditor docPath="deck.pptx" onSaved={vi.fn()} />);
    await screen.findByTestId("mock-pptx-editor");

    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
    await screen.findByText(/changed on disk/i);
  });
});
