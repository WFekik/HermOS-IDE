// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { PluginsPanel } from "./plugins-panel";
import { useAppStore } from "@/stores/app-store";
import { apiGet } from "@/lib/api-client";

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
});
