// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { IntegrationContentRenderer } from "./integration-content";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

afterEach(cleanup);

describe("IntegrationContentRenderer", () => {
  it("pretty-prints JSON inside MCP text content blocks", () => {
    render(
      <IntegrationContentRenderer
        value={[{ type: "text", text: '{"status":"ok","count":3}' }]}
      />,
    );
    expect(screen.getByText(/"status": "ok"/)).toBeTruthy();
    expect(screen.getByText(/"count": 3/)).toBeTruthy();
  });

  it("renders safe raster base64 images and rejects SVG/unsafe image types", () => {
    const { container } = render(
      <IntegrationContentRenderer
        value={[
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
          { type: "image", mimeType: "image/svg+xml", data: "PHN2Zz48L3N2Zz4=" },
        ]}
      />,
    );
    const imgs = container.querySelectorAll("img");
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
  });

  it("renders MCP resource blocks and error banners", () => {
    render(
      <IntegrationContentRenderer
        value={[
          {
            type: "resource",
            resource: { uri: "file:///tmp/demo.txt", mimeType: "text/plain", text: "hello world" },
          },
        ]}
      />,
    );
    expect(screen.getByText("file:///tmp/demo.txt")).toBeTruthy();
    expect(screen.getByText("hello world")).toBeTruthy();

    render(<IntegrationContentRenderer error="Connection refused" />);
    expect(screen.getByText("Connection refused")).toBeTruthy();
  });
});
