// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { MediaPanel } from "./media-panel";

afterEach(cleanup);

describe("MediaPanel (JPG / JPEG / PNG / uploads / screenshots)", () => {
  it("renders JPG/JPEG workspace or upload media with natural dimensions, zoom, reload, and download", () => {
    render(
      <MediaPanel
        src="/api/attachments/att-jpg-1"
        title="photo.jpeg"
        filePath="assets/photo.jpeg"
        mimeType="image/jpeg"
        sizeBytes={24576}
      />,
    );

    const img = screen.getByRole("img", { name: "photo.jpeg" }) as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("/api/attachments/att-jpg-1");
    expect(img.getAttribute("decoding")).toBe("async");
    expect(screen.getByText("JPEG")).toBeTruthy();
    expect(screen.getByText("24.0 KB")).toBeTruthy();

    Object.defineProperty(img, "naturalWidth", { value: 1920, configurable: true });
    Object.defineProperty(img, "naturalHeight", { value: 1080, configurable: true });
    fireEvent.load(img);

    expect(screen.getByText("1920×1080")).toBeTruthy();

    // Zoom in and verify percent indicator updates
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(screen.getByText("125%")).toBeTruthy();

    // Reset back to Fit
    fireEvent.click(screen.getByRole("button", { name: "Fit to view" }));
    expect(screen.getByText("Fit")).toBeTruthy();

    // Reload appends cache-buster on HTTP URLs
    fireEvent.click(screen.getByRole("button", { name: "Reload media" }));
    expect(screen.getByRole("img", { name: "photo.jpeg" }).getAttribute("src")).toContain("_t=1");

    const dl = screen.getByRole("link", { name: "Download media" });
    expect(dl.getAttribute("download")).toBe("photo.jpeg");
  });

  it("renders inline PNG dataUrl screenshots without mutating data URLs on reload and recovers on load error", () => {
    const dataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    render(
      <MediaPanel
        src={dataUrl}
        title="Screenshot 1.png"
        mimeType="image/png"
      />,
    );

    const img = screen.getByRole("img", { name: "Screenshot 1.png" }) as HTMLImageElement;
    fireEvent.click(screen.getByRole("button", { name: "Reload media" }));
    expect(screen.getByRole("img", { name: "Screenshot 1.png" }).getAttribute("src")).toBe(dataUrl);

    fireEvent.error(img);
    expect(screen.getByText(/Unable to render inline preview/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });
});
