// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, waitFor, screen, fireEvent } from "@testing-library/react";

const apiPostMock = vi.fn();

vi.mock("@/lib/api-client", () => ({
  apiPost: (...args: unknown[]) => apiPostMock(...args),
}));

vi.mock("@/lib/instance-token", () => ({
  getInstanceToken: vi.fn().mockResolvedValue(null),
  INSTANCE_TOKEN_HEADER: "x-hermos-instance-token",
}));

const mockSave = vi.fn();

vi.mock("@eigenpal/docx-editor-react", () => ({
  DocxEditor: React.forwardRef(function MockDocxEditor(
    props: { renderTitleBarRight?: () => React.ReactNode },
    ref: React.ForwardedRef<{ save: () => Promise<ArrayBuffer | null> }>,
  ) {
    React.useImperativeHandle(ref, () => ({ save: mockSave }));
    return (
      <div className="ep-root dark">
        <div>{props.renderTitleBarRight?.()}</div>
        <div className="layout-page">
          <img
            alt="Magnetisation curve"
            src="data:image/x-emf;base64,AQAAAGAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgRU1G"
          />
        </div>
      </div>
    );
  }),
}));

vi.mock("@eigenpal/docx-editor-react/styles.css", () => ({}));

import { DocxNativeEditor } from "./docx-editor";

describe("DocxNativeEditor", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    apiPostMock.mockResolvedValue({
      ok: true,
      dataUri: "data:image/png;base64,iVBORw0KGgo=",
    });
    mockSave.mockResolvedValue(new TextEncoder().encode("PK\x03\x04saved").buffer);
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("wraps editor in hermos-docx-shell and auto-converts broken EMF images to PNG", async () => {
    const ab = new TextEncoder().encode("PK\x03\x04dummy-docx").buffer;
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      arrayBuffer: async () => ab,
    } as unknown as Response);

    const { container } = render(
      <DocxNativeEditor docPath="report.docx" onSaved={vi.fn()} />,
    );

    await waitFor(() => {
      expect(container.querySelector(".hermos-docx-shell")).not.toBeNull();
    });

    const img = await waitFor(() => {
      const el = container.querySelector("img");
      if (!el) throw new Error("image not mounted");
      return el;
    });

    fireEvent.error(img);

    await waitFor(() => {
      expect(apiPostMock).toHaveBeenCalledWith(
        "/api/office/convert-image",
        expect.objectContaining({
          dataUri: expect.stringContaining("data:image/x-emf;base64,"),
        }),
      );
      expect(img.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
    });
  });

  it("does not render a separate embedded-charts panel for documents with Word charts", async () => {
    const ab = new TextEncoder().encode("PK\x03\x04word/charts/chart1.xml").buffer;
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ "x-updated-at": "1700000000123" }),
      arrayBuffer: async () => ab,
    } as unknown as Response);

    render(<DocxNativeEditor docPath="essais.docx" onSaved={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByTestId("native-docx-editor")).toBeTruthy();
    });

    expect(screen.queryByTestId("docx-embedded-charts")).toBeNull();
  });

  it("sends millisecond x-updated-at header back on save to avoid false 409 conflicts", async () => {
    const ab = new TextEncoder().encode("PK\x03\x04dummy").buffer;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({
          "x-updated-at": "1700000000456",
          "last-modified": new Date(1700000000000).toUTCString(),
        }),
        arrayBuffer: async () => ab,
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, updatedAt: 1700000001789 }),
      } as unknown as Response);
    global.fetch = fetchMock;

    const onSaved = vi.fn();
    render(<DocxNativeEditor docPath="report.docx" onSaved={onSaved} />);

    const saveBtn = await waitFor(() => {
      const btn = screen.getByRole("button", { name: /^save$/i }) as HTMLButtonElement;
      if (btn.disabled) throw new Error("save disabled");
      return btn;
    });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const putInit = fetchMock.mock.calls[1][1] as RequestInit;
      const headers = putInit.headers as Record<string, string>;
      expect(headers["x-expected-updated-at"]).toBe("1700000000456");
      expect(onSaved).toHaveBeenCalledWith(1700000001789);
    });
  });

  it("selects embedded chart images on tap instead of placing a text caret", async () => {
    const ab = new TextEncoder().encode("PK\x03\x04dummy-docx").buffer;
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      arrayBuffer: async () => ab,
    } as unknown as Response);

    const { container } = render(
      <DocxNativeEditor docPath="chart.docx" onSaved={vi.fn()} />,
    );

    const img = await waitFor(() => {
      const el = container.querySelector("img");
      if (!el) throw new Error("image not mounted");
      return el;
    });

    const chartSvg = `<svg xmlns="http://www.w3.org/2000/svg"><!--hermos-chart:42--></svg>`;
    img.setAttribute("src", `data:image/svg+xml;base64,${btoa(chartSvg)}`);

    const mousedown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    img.dispatchEvent(mousedown);

    expect(mousedown.defaultPrevented).toBe(true);
    expect(img.dataset.hermosChart).toBe("true");
    expect(img.dataset.hermosChartSelected).toBe("true");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(img.dataset.hermosChartSelected).toBeUndefined();
  });

  it("lets native Eigenpal resizable chart images receive mousedown for 8-handle resizing", async () => {
    const ab = new TextEncoder().encode("PK\x03\x04dummy-docx").buffer;
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      arrayBuffer: async () => ab,
    } as unknown as Response);

    const { container } = render(
      <DocxNativeEditor docPath="chart-native.docx" onSaved={vi.fn()} />,
    );

    const img = await waitFor(() => {
      const el = container.querySelector("img");
      if (!el) throw new Error("image not mounted");
      return el;
    });

    img.className = "layout-run layout-run-image";
    img.dataset.pmStart = "14";
    const chartSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200"><!--hermos-chart:7--></svg>`;
    img.setAttribute("src", `data:image/svg+xml;base64,${btoa(chartSvg)}`);

    const mousedown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    img.dispatchEvent(mousedown);

    expect(mousedown.defaultPrevented).toBe(false);
    expect(img.dataset.hermosChart).toBe("true");
    expect(img.dataset.hermosChartSelected).toBeUndefined();
  });

  it("senses and selects a chart even when hovering or clicking an empty paragraph covering its body", async () => {
    const ab = new TextEncoder().encode("PK\x03\x04dummy-docx").buffer;
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      arrayBuffer: async () => ab,
    } as unknown as Response);

    const { container } = render(
      <DocxNativeEditor docPath="chart-overlay.docx" onSaved={vi.fn()} />,
    );

    const page = await waitFor(() => {
      const el = container.querySelector(".layout-page");
      if (!el) throw new Error("page not mounted");
      return el as HTMLElement;
    });

    const shell = container.querySelector(".hermos-docx-shell") as HTMLElement;
    const img = page.querySelector("img") as HTMLImageElement;
    const wrapper = document.createElement("div");
    wrapper.className = "layout-cell-floating-image";
    wrapper.dataset.pmStart = "27";
    img.remove();
    const chartSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200"><!--hermos-chart:9--></svg>`;
    img.setAttribute("src", `data:image/svg+xml;base64,${btoa(chartSvg)}`);
    img.dataset.hermosChart = "true";
    vi.spyOn(img, "getBoundingClientRect").mockReturnValue({
      left: 50,
      top: 50,
      right: 350,
      bottom: 250,
      width: 300,
      height: 200,
      x: 50,
      y: 50,
      toJSON: () => ({}),
    });
    wrapper.appendChild(img);
    page.appendChild(wrapper);

    const coveringParagraph = document.createElement("div");
    coveringParagraph.className = "layout-paragraph";
    coveringParagraph.textContent = " ";
    page.appendChild(coveringParagraph);

    // Seed a stray non-collapsed browser text selection inside the shell.
    const strayRange = document.createRange();
    strayRange.selectNodeContents(coveringParagraph);
    const domSel = window.getSelection();
    domSel?.removeAllRanges();
    domSel?.addRange(strayRange);
    expect(domSel?.isCollapsed).toBe(false);

    fireEvent.mouseMove(coveringParagraph, { clientX: 180, clientY: 140 });
    expect(shell.dataset.hermosOverChart).toBe("true");
    expect(wrapper.dataset.hermosChartHovered).toBe("true");

    const forwarded = vi.fn();
    wrapper.addEventListener("mousedown", forwarded);

    const downOnCover = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 180,
      clientY: 140,
    });
    coveringParagraph.dispatchEvent(downOnCover);

    expect(downOnCover.defaultPrevented).toBe(true);
    expect(forwarded).toHaveBeenCalledTimes(1);
    expect(window.getSelection()?.isCollapsed).toBe(true);

    fireEvent.mouseMove(coveringParagraph, { clientX: 450, clientY: 320 });
    expect(shell.dataset.hermosOverChart).toBeUndefined();
    expect(wrapper.dataset.hermosChartHovered).toBeUndefined();
  });
});
