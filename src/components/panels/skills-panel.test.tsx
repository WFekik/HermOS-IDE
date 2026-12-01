// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { SkillsPanel } from "./skills-panel";
import { useAppStore } from "@/stores/app-store";
import { apiGet, apiDelete } from "@/lib/api-client";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock("@/hooks/use-translation", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

vi.mock("@/lib/api-client", () => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiDelete: vi.fn().mockResolvedValue({ ok: true }),
  ApiRequestError: class ApiRequestError extends Error {
    status = 500;
  },
}));

describe("SkillsPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      skills: [
        {
          id: "sk-1",
          name: "docx-helper",
          type: "skill",
          version: "1.0.0",
          source: "imported",
          enabled: true,
          createdAt: "2026-01-01T00:00:00.000Z",
          manifest: {
            tools: [
              {
                name: "inspect_docx",
                description: "Inspect OOXML layout",
                inputSchema: {
                  type: "object",
                  properties: { path: { type: "string" } },
                },
              },
            ],
          },
        } as never,
      ],
      refreshSkills: vi.fn().mockResolvedValue(undefined),
      togglePlugin: vi.fn().mockResolvedValue(undefined),
      setComposerDraft: vi.fn(),
      activeConversationId: "c-1",
    });
  });

  afterEach(cleanup);

  it("confirms deletion via AlertDialog, shows tool schema in Test Skill dialog, and handles store error + safe links", async () => {
    render(<SkillsPanel />);

    // Delete confirms via AlertDialog
    fireEvent.click(screen.getByRole("button", { name: "delete" }));
    expect(apiDelete).not.toHaveBeenCalled();
    expect(await screen.findByText(/permanently removes the skill/i)).toBeTruthy();
    const confirmBtns = screen.getAllByRole("button", { name: "delete" });
    fireEvent.click(confirmBtns[confirmBtns.length - 1]);
    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/skills/sk-1"));

    // Test dialog shows description & inputSchema
    fireEvent.click(screen.getByRole("button", { name: "test" }));
    expect(await screen.findByText("Inspect OOXML layout")).toBeTruthy();
    expect(screen.getByText(/"path": \{/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "close" }));

    // Store tab shows inline error + Retry, then validates sourceUrl
    vi.mocked(apiGet)
      .mockRejectedValueOnce(new Error("Skills registry unreachable"))
      .mockResolvedValueOnce({
        skills: [
          {
            id: "s-bad",
            name: "bad-skill",
            title: "Bad Skill",
            description: "Bad",
            author: "x",
            category: "misc",
            sourceUrl: "javascript:alert(1)",
            tags: [],
            allowedTools: [],
            skillMarkdown: "",
          },
          {
            id: "s-good",
            name: "good-skill",
            title: "Good Skill",
            description: "Good",
            author: "x",
            category: "misc",
            sourceUrl: "https://github.com/org/skill",
            tags: [],
            allowedTools: [],
            skillMarkdown: "",
          },
        ],
      });

    fireEvent.mouseDown(screen.getByRole("tab", { name: /Skills Store/i }));
    fireEvent.click(screen.getByRole("tab", { name: /Skills Store/i }));

    expect(await screen.findByText("Skills registry unreachable")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "retry" }));

    await screen.findByText("Good Skill");
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute("href")).toBe("https://github.com/org/skill");
  });
});
