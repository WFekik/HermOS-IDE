// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup } from "@testing-library/react";
import { MentionAutocomplete, detectTrigger } from "./mention-autocomplete";
import { useAppStore } from "@/stores/app-store";

vi.mock("@/lib/api-client", () => ({
  apiGet: vi.fn().mockResolvedValue({
    tree: [
      {
        name: "src",
        path: "src",
        type: "dir",
        children: [{ name: "index.ts", path: "src/index.ts", type: "file" }],
      },
    ],
  }),
  ApiRequestError: class ApiRequestError extends Error {
    status = 500;
  },
}));

describe("MentionAutocomplete", () => {
  beforeEach(() => {
    useAppStore.setState({
      language: "en",
      mcpServers: [],
      skills: [],
      agentPresets: [
        {
          id: "builtin-1",
          name: "General Agent",
          description: "Capable general-purpose assistant",
          systemPrompt: "general",
          provider: "openai",
          model: "gpt-4o",
          isBuiltin: true,
        },
        {
          id: "builtin-2",
          name: "Security Auditor",
          description: "Reviews code",
          systemPrompt: "sec",
          provider: "openai",
          model: "gpt-4o",
          isBuiltin: true,
        },
        {
          id: "custom-1",
          name: "Release Manager",
          description: "Handles tags and releases",
          systemPrompt: "rel",
          provider: "openai",
          model: "gpt-4o",
          isBuiltin: false,
        },
      ],
      providers: [
        {
          id: "openai",
          name: "OpenAI",
          description: "Cloud",
          requiresKey: true,
          models: [{ id: "gpt-4o", name: "GPT-4o", contextWindow: 128000 }],
        },
      ],
      providerKeys: [{ provider: "openai" } as never],
    });
  });

  afterEach(cleanup);

  it("hides builtin /agent preset spam and shows real commands + configured /model entries", async () => {
    render(
      <MentionAutocomplete
        trigger={{ kind: "command", start: 0, end: 1, query: "" }}
        onPick={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("/git")).toBeTruthy();
      expect(screen.getByText("/context")).toBeTruthy();
      expect(screen.getByText("/files")).toBeTruthy();
      expect(screen.getByText("/mode architect")).toBeTruthy();
      expect(screen.getByText("/model openai/gpt-4o")).toBeTruthy();
      expect(screen.getByText("/agent Release Manager")).toBeTruthy();
    });

    expect(screen.queryByText("/agent General Agent")).toBeNull();
    expect(screen.queryByText("/agent Security Auditor")).toBeNull();
  });

  it("surfaces live @git, @terminal, @rule, @folder, and @file mentions without builtin agents", async () => {
    render(
      <MentionAutocomplete
        trigger={{ kind: "mention", start: 0, end: 1, query: "" }}
        onPick={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("option", { name: /@git/i })).toBeTruthy();
      expect(screen.getByRole("option", { name: /@terminal/i })).toBeTruthy();
      expect(screen.getByRole("option", { name: /@rule/i })).toBeTruthy();
      expect(screen.getByRole("option", { name: /src\/.*directory listing/i })).toBeTruthy();
      expect(screen.getByRole("option", { name: /src\/index\.ts/i })).toBeTruthy();
      expect(screen.getByRole("option", { name: /Release Manager/i })).toBeTruthy();
    });

    expect(screen.queryByText("General Agent")).toBeNull();
    expect(screen.queryByText("Security Auditor")).toBeNull();
  });

  it("keeps command trigger active while filtering /mode and /model arguments", () => {
    expect(detectTrigger("/mode arch", 10)).toEqual({
      kind: "command",
      start: 0,
      end: 10,
      query: "mode arch",
    });
    expect(detectTrigger("/model openai/gpt", 17)).toEqual({
      kind: "command",
      start: 0,
      end: 17,
      query: "model openai/gpt",
    });
    expect(detectTrigger("Check @git", 10)).toEqual({
      kind: "mention",
      start: 6,
      end: 10,
      query: "git",
    });
  });
});
