// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  isAllowedUrlScheme,
  openExternalUrl,
  setupGlobalLinkInterceptor,
  MSSTORE_PDP_URI,
  MSSTORE_UPDATES_URI,
} from "./open-external";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

describe("open-external", () => {
  describe("isAllowedUrlScheme", () => {
    it("allows valid http and https URLs", () => {
      expect(isAllowedUrlScheme("http://example.com")).toBe(true);
      expect(isAllowedUrlScheme("https://github.com/WFekik/HermOS-IDE")).toBe(true);
      expect(isAllowedUrlScheme("HTTPS://GITHUB.COM")).toBe(true);
    });

    it("allows mailto links and the allowlisted Microsoft Store URIs", () => {
      expect(isAllowedUrlScheme("mailto:support@hermos.ai")).toBe(true);
      expect(isAllowedUrlScheme(MSSTORE_PDP_URI)).toBe(true);
      expect(isAllowedUrlScheme("ms-windows-store://pdp/?productid=9njxknss00wq")).toBe(true);
      expect(isAllowedUrlScheme(MSSTORE_UPDATES_URI)).toBe(true);
      expect(isAllowedUrlScheme("MS-WINDOWS-STORE://DownloadsAndUpdates")).toBe(true);
    });

    it("rejects javascript:, data:, file:, arbitrary store URIs, and other unsafe schemes", () => {
      expect(isAllowedUrlScheme("javascript:alert(1)")).toBe(false);
      expect(isAllowedUrlScheme("data:text/html,<script>alert(1)</script>")).toBe(false);
      expect(isAllowedUrlScheme("file:///etc/passwd")).toBe(false);
      expect(isAllowedUrlScheme("vbscript:msgbox(1)")).toBe(false);
      expect(isAllowedUrlScheme("ms-windows-store://home")).toBe(false);
      expect(isAllowedUrlScheme("ms-windows-store://pdp/?ProductId=OTHER123")).toBe(false);
      expect(isAllowedUrlScheme("")).toBe(false);
    });
  });

  describe("openExternalUrl", () => {
    let originalWindowOpen: typeof window.open;
    const mockInvoke = vi.mocked(invoke);

    beforeEach(() => {
      originalWindowOpen = window.open;
      window.open = vi.fn().mockReturnValue({ opener: null });
      mockInvoke.mockReset();
    });

    afterEach(() => {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      vi.unstubAllGlobals();
      window.open = originalWindowOpen;
      vi.restoreAllMocks();
    });

    it("opens valid web URLs via window.open in web mode", async () => {
      const result = await openExternalUrl("https://example.com");
      expect(result).toBe(true);
      expect(window.open).toHaveBeenCalledWith(
        "https://example.com",
        "_blank",
        "noopener,noreferrer"
      );
    });

    it("invokes Tauri open_external_url first in desktop mode", async () => {
      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
      mockInvoke.mockResolvedValue(undefined);
      const mockFetch = vi.fn();
      vi.stubGlobal("fetch", mockFetch);

      const result = await openExternalUrl(MSSTORE_PDP_URI);
      expect(result).toBe(true);
      expect(mockInvoke).toHaveBeenCalledWith("open_external_url", { url: MSSTORE_PDP_URI });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("falls back to /api/system/open-url when Tauri invoke fails", async () => {
      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
      mockInvoke.mockRejectedValue(new Error("command missing"));
      const mockFetch = vi.fn().mockResolvedValue({ ok: true });
      vi.stubGlobal("fetch", mockFetch);

      const result = await openExternalUrl(MSSTORE_PDP_URI);
      expect(result).toBe(true);
      expect(mockFetch).toHaveBeenCalledWith(
        "/api/system/open-url",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ url: MSSTORE_PDP_URI }),
        })
      );
    });

    it("blocks malicious or disallowed schemes", async () => {
      const result = await openExternalUrl("javascript:evil()");
      expect(result).toBe(false);
      expect(window.open).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalled();
    });
  });

  describe("setupGlobalLinkInterceptor", () => {
    let cleanup: () => void;

    afterEach(() => {
      cleanup?.();
    });

    it("installs and cleans up event listener without errors", () => {
      cleanup = setupGlobalLinkInterceptor();
      expect(typeof cleanup).toBe("function");
    });
  });
});
