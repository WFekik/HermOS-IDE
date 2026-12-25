// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, act } from "@testing-library/react";
import { PdfNativeEditor } from "./pdf-editor";

let committedCb: (() => void) | null = null;
let clearedCb: (() => void) | null = null;

const redactionMock = vi.hoisted(() => ({
  updateSettings: vi.fn(),
  markSelection: vi.fn(async () => ({ marks: [{ ref: "m1" }] })),
  updateLabel: vi.fn(async () => ({ mark: { ref: "m1" } })),
  apply: vi.fn(async () => ({})),
}));

const selectionMock = vi.hoisted(() => ({
  onCommitted: vi.fn((cb: () => void) => {
    committedCb = cb;
    return () => {
      committedCb = null;
    };
  }),
  onCleared: vi.fn((cb: () => void) => {
    clearedCb = cb;
    return () => {
      clearedCb = null;
    };
  }),
  selectLineAt: vi.fn(() => true),
  selectWordAt: vi.fn(() => true),
  readText: vi.fn(async () => "Transformateur TR1"),
  getAnchor: vi.fn(() => ({
    page: 0,
    bounds: { x: 100, y: 120, width: 120, height: 14 },
  })),
}));

const stageMock = vi.hoisted(() => ({
  getPageAt: vi.fn(() => ({ ref: 0, point: { x: 110, y: 125 }, scale: 1, rotation: 0, zoom: 1 })),
  pageRectToViewport: vi.fn(() => ({ x: 140, y: 160, width: 150, height: 18 })),
  getViewportSize: vi.fn(() => ({ width: 600, height: 500 })),
}));

const commandsMock = vi.hoisted(() => ({
  execute: vi.fn(async () => ({ ok: true })),
}));

const downloadMock = vi.hoisted(() =>
  vi.fn(async () => new Uint8Array([37, 80, 68, 70, 45, 49])),
);

vi.mock("@embedpdf/viewer-react", () => ({
  PDFViewer: ({
    onReady,
  }: {
    onReady?: (viewer: {
      documents: { getActive: () => null; download: () => Promise<Uint8Array> };
      commands: { execute: (id: string) => Promise<{ ok: boolean }> };
      tryGet: (name: string) => unknown;
      watch: (
        read: () => unknown,
        onChange: (v: unknown) => void,
        opts?: { immediate?: boolean },
      ) => () => void;
    }) => void;
  }) => {
    React.useEffect(() => {
      onReady?.({
        documents: {
          getActive: () => null,
          download: downloadMock,
        },
        commands: commandsMock,
        tryGet: (name: string) => {
          if (name === "redaction") return redactionMock;
          if (name === "selection") return selectionMock;
          if (name === "stage") return stageMock;
          return null;
        },
        watch: (read, onChange, opts) => {
          if (opts?.immediate) onChange(read());
          return () => {};
        },
      });
    }, [onReady]);
    return <div data-testid="mock-embedpdf-viewer" />;
  },
}));

vi.mock("@/lib/instance-token", () => ({
  getInstanceToken: vi.fn(async () => null),
  INSTANCE_TOKEN_HEADER: "x-hermos-token",
}));

describe("PdfNativeEditor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    committedCb = null;
    clearedCb = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55]), {
          status: 200,
          headers: { "last-modified": new Date(1000).toUTCString() },
        }),
      ),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("opens inline editor on click without dragging, applies with lowercase helvetica, and supports Undo rollback", async () => {
    render(<PdfNativeEditor docPath="contract.pdf" updatedAt={1000} onSaved={vi.fn()} />);
    const viewer = await screen.findByTestId("mock-embedpdf-viewer");

    fireEvent.pointerDown(viewer, { clientX: 120, clientY: 160, button: 0 });
    fireEvent.pointerUp(viewer, { clientX: 120, clientY: 160, button: 0 });

    await waitFor(() => {
      expect(stageMock.getPageAt).toHaveBeenCalledTimes(1);
      expect(selectionMock.selectLineAt).toHaveBeenCalledWith(0, { x: 110, y: 125 });
    });

    const input = await screen.findByLabelText("Edit selected PDF text");
    expect((input as HTMLInputElement).value).toBe("Transformateur TR1");

    fireEvent.change(input, { target: { value: "Transformateur TR2" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(redactionMock.updateSettings).toHaveBeenCalledWith({
        overlay: {
          fill: "#FFFFFF",
          text: {
            color: "#111827",
            fontFamily: "helvetica",
            fontSize: 0,
          },
        },
      });
      expect(redactionMock.markSelection).toHaveBeenCalledTimes(1);
      expect(redactionMock.updateLabel).toHaveBeenCalledWith("m1", {
        overlayText: "Transformateur TR2",
        repeat: false,
      });
      expect(redactionMock.apply).toHaveBeenCalledWith(["m1"]);
    });

    const undoBtn = await screen.findByRole("button", { name: /Undo/i });
    expect((undoBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(undoBtn);
    await waitFor(() => {
      expect((screen.getByRole("button", { name: /Undo/i }) as HTMLButtonElement).disabled).toBe(true);
    });
  });

  it("maps clicks and inline editor placement using the inner EmbedPDF stage surface offset", async () => {
    render(<PdfNativeEditor docPath="offset.pdf" updatedAt={1000} onSaved={vi.fn()} />);
    const viewer = await screen.findByTestId("mock-embedpdf-viewer");
    const viewport = viewer.parentElement as HTMLElement;
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 80,
      right: 900,
      bottom: 640,
      width: 800,
      height: 560,
      x: 100,
      y: 80,
      toJSON: () => ({}),
    });

    const surface = document.createElement("div");
    surface.style.position = "relative";
    surface.style.overflow = "hidden";
    surface.style.touchAction = "none";
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
      left: 300,
      top: 140,
      right: 900,
      bottom: 640,
      width: 600,
      height: 500,
      x: 300,
      y: 140,
      toJSON: () => ({}),
    });
    viewer.appendChild(surface);

    fireEvent.pointerDown(surface, { clientX: 350, clientY: 200, button: 0 });
    fireEvent.pointerUp(surface, { clientX: 350, clientY: 200, button: 0 });

    await waitFor(() => {
      // Stage-relative point: (350 - 300, 200 - 140) = (50, 60), NOT (250, 120).
      expect(stageMock.getPageAt).toHaveBeenCalledWith({ x: 50, y: 60 });
    });

    const editor = await screen.findByTestId("pdf-inline-editor");
    // Projected (140, 160) + stage offset (300 - 100, 140 - 80) = (340, 220).
    expect(editor.style.left).toBe("340px");
    expect(editor.style.top).toBe("220px");
    // No chunky floating ring box around the inline input.
    const input = screen.getByLabelText("Edit selected PDF text");
    expect(input.className).not.toContain("ring-2");
    expect(input.className).not.toContain("shadow-lg");
  });

  it("supports drag selection commit and Revert rollback", async () => {
    render(<PdfNativeEditor docPath="contract.pdf" updatedAt={1000} onSaved={vi.fn()} />);
    await screen.findByTestId("mock-embedpdf-viewer");

    await act(async () => {
      committedCb?.();
    });
    const input = await screen.findByLabelText("Edit selected PDF text");
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(redactionMock.apply).toHaveBeenCalledTimes(1);
    });

    const revertBtn = screen.getByRole("button", { name: /Revert/i });
    expect((revertBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(revertBtn);
    await waitFor(() => {
      expect((screen.getByRole("button", { name: /Revert/i }) as HTMLButtonElement).disabled).toBe(true);
    });
  });

  it("dismisses inline editor when PDF selection clears", async () => {
    render(<PdfNativeEditor docPath="contract.pdf" updatedAt={1000} onSaved={vi.fn()} />);
    await screen.findByTestId("mock-embedpdf-viewer");

    await act(async () => {
      committedCb?.();
    });
    await screen.findByTestId("pdf-inline-editor");

    await act(async () => {
      clearedCb?.();
    });
    expect(screen.queryByTestId("pdf-inline-editor")).toBeNull();
  });

  it("activates EmbedPDF free-text tool from the Add text button", async () => {
    render(<PdfNativeEditor docPath="contract.pdf" updatedAt={1000} onSaved={vi.fn()} />);
    await screen.findByTestId("mock-embedpdf-viewer");

    fireEvent.click(screen.getByRole("button", { name: /Add text/i }));
    expect(commandsMock.execute).toHaveBeenCalledWith("tool:free-text");
  });
});
