// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { PluginsPanel } from "./plugins-panel";
import { useAppStore } from "@/stores/app-store";
import { apiGet, apiPost } from "@/lib/api-client";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock("@/hooks/use-translation", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

vi.mock("@/lib/api-client", () => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  ApiRequestError: class ApiRequestError extends Error {
    status = 500;
  },
}));

describe("PluginsPanel", () => {
  const deletePlugin = vi.fn().mockResolvedValue(true);

  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      plugins: [
        {
          id: "plug-1",
          name: "slack-webhook",
          type: "plugin",
          version: "1.0.0",
          source: "store",
          enabled: true,
          hasSecrets: true,
          createdAt: "2026-01-01T00:00:00.000Z",
          manifest: {
            tools: [
              {
                name: "post_message",
                description: "Send a message to Slack",
                inputSchema: {
                  type: "object",
                  properties: { text: { type: "string" } },
                  required: ["text"],
                },
              },
            ],
          },
        } as never,
      ],
      refreshPlugins: vi.fn().mockResolvedValue(undefined),
      togglePlugin: vi.fn().mockResolvedValue(undefined),
      deletePlugin,
      configurePlugin: vi.fn().mockResolvedValue(null),
    });
  });

  afterEach(cleanup);

  it("confirms deletion via AlertDialog, shows tool schema in Test dialog, and renders store error + Retry + safe links", async () => {
    render(<PluginsPanel />);

    // Delete requires AlertDialog confirmation
    fireEvent.click(screen.getByRole("button", { name: "remove" }));
    expect(deletePlugin).not.toHaveBeenCalled();
    expect(await screen.findByText(/removes the plugin/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "delete" }));
    await waitFor(() => expect(deletePlugin).toHaveBeenCalledWith("plug-1"));

    // Test dialog displays description & inputSchema
    fireEvent.click(screen.getByRole("button", { name: /Test \(1\)/i }));
    expect(await screen.findByText("Send a message to Slack")).toBeTruthy();
    expect(screen.getByText(/"required": \[/)).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]);

    // Store tab shows inline error + Retry, then filters unsafe homepage links
    vi.mocked(apiGet)
      .mockRejectedValueOnce(new Error("Catalog offline"))
      .mockResolvedValueOnce({
        plugins: [
          {
            id: "cat-1",
            title: "Bad Link Plugin",
            category: "dev",
            author: "me",
            tags: [],
            manifest: {
              name: "bad",
              version: "1.0.0",
              homepage: "javascript:alert(1)",
              tools: [],
            },
          },
          {
            id: "cat-2",
            title: "Good Link Plugin",
            category: "dev",
            author: "me",
            tags: [],
            manifest: {
              name: "good",
              version: "1.0.0",
              homepage: "https://example.com/plugin",
              tools: [],
            },
          },
        ],
      });

    fireEvent.mouseDown(screen.getByRole("tab", { name: /Plugins Store/i }));
    fireEvent.click(screen.getByRole("tab", { name: /Plugins Store/i }));

    expect(await screen.findByText("Catalog offline")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "retry" }));

    await screen.findByText("Good Link Plugin");
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute("href")).toBe("https://example.com/plugin");
  });

  it("bounds Install HermOS Plugin modal height, disables textarea spellcheck, formats JSON, and validates manifest JSON", async () => {
    vi.mocked(apiPost).mockResolvedValueOnce({ ok: true });
    render(<PluginsPanel />);

    fireEvent.click(screen.getByRole("button", { name: /Install/i }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.className).toContain("max-h-[85vh]");
    expect(dialog.className).toContain("flex-col");
    expect(dialog.className).toContain("overflow-hidden");

    const header = dialog.querySelector('[data-slot="dialog-header"]');
    const footer = dialog.querySelector('[data-slot="dialog-footer"]');
    expect(header?.className).toContain("shrink-0");
    expect(footer?.className).toContain("shrink-0");

    const manifestTab = screen.getByRole("tab", { name: /Manifest JSON/i });
    fireEvent.mouseDown(manifestTab);
    fireEvent.click(manifestTab);

    const textarea = (await screen.findByLabelText("hermos-plugin.json")) as HTMLTextAreaElement;
    expect(textarea.getAttribute("spellcheck")).toBe("false");
    expect(textarea.getAttribute("autocorrect")).toBe("off");
    expect(textarea.getAttribute("autocapitalize")).toBe("off");
    expect(textarea.getAttribute("wrap")).toBe("off");
    expect(textarea.className).toContain("field-sizing-fixed");
    expect(textarea.className).toContain("overflow-auto");
    expect(textarea.className).toContain("max-h-[42vh]");

    const scrollBody = textarea.closest(".overflow-y-auto");
    expect(scrollBody?.className).toContain("min-h-0");
    expect(scrollBody?.className).toContain("flex-1");

    // Invalid JSON shows inline alert and disables submission
    fireEvent.change(textarea, { target: { value: "{invalid" } });
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(textarea.getAttribute("aria-invalid")).toBe("true");
    const installBtn = screen.getByRole("button", { name: "Install Plugin" }) as HTMLButtonElement;
    expect(installBtn.disabled).toBe(true);

    // Valid compact JSON formats cleanly and submits
    fireEvent.change(textarea, {
      target: { value: '{"name":"demo-plug","version":"1.0.0","type":"plugin","tools":[]}' },
    });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Format JSON" }));
    expect(textarea.value).toContain('\n  "name": "demo-plug"');

    fireEvent.click(screen.getByRole("button", { name: "Install Plugin" }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/plugins/install", {
        mode: "manifest",
        manifest: { name: "demo-plug", version: "1.0.0", type: "plugin", tools: [] },
        source: "custom-json",
      }),
    );
  });

  it("keeps Configure and Test dialogs viewport-bounded with spellcheck-disabled JSON args", async () => {
    render(<PluginsPanel />);

    fireEvent.click(screen.getByRole("button", { name: /Config/i }));
    const configDialog = await screen.findByRole("dialog");
    expect(configDialog.className).toContain("max-h-[85vh]");
    expect(configDialog.className).toContain("overflow-hidden");
    expect(configDialog.querySelector(".min-h-0.flex-1.overflow-y-auto")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    fireEvent.click(screen.getByRole("button", { name: /Test \(1\)/i }));
    const testDialog = await screen.findByRole("dialog");
    expect(testDialog.className).toContain("max-h-[85vh]");
    expect(testDialog.className).toContain("overflow-hidden");
    const argsTextarea = testDialog.querySelector("textarea");
    expect(argsTextarea?.getAttribute("spellcheck")).toBe("false");
    expect(argsTextarea?.getAttribute("autocorrect")).toBe("off");
    expect(argsTextarea?.getAttribute("autocapitalize")).toBe("off");
    expect(argsTextarea?.className).toContain("field-sizing-fixed");
    expect(argsTextarea?.className).toContain("overflow-y-auto");
  });
});
