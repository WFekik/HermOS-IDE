// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { ModelSelector } from "./model-selector";
import { useAppStore } from "@/stores/app-store";

afterEach(cleanup);

describe("ModelSelector", () => {
  beforeEach(() => {
    useAppStore.setState({
      language: "en",
      activeConversationId: "conv-1",
      selectedProvider: "openai",
      selectedModel: "gpt-4o",
      runtimeContextWindows: {},
      activeRuntimeContextByConversation: {},
      providers: [
        {
          id: "openai",
          name: "OpenAI",
          description: "OpenAI",
          free: false,
          requiresKey: true,
          models: [
            { id: "gpt-4o", name: "GPT-4o", contextWindow: 128000 },
          ],
        },
      ],
      providerKeys: [],
    });
  });

  it("shows missing BYOK key warning and Add Key CTA when key is missing", () => {
    render(<ModelSelector />);
    const trigger = screen.getByRole("button", { name: /select provider/i });
    expect(trigger.title.toLowerCase()).toContain("no key");
    expect(screen.getByTestId("selected-model-context").textContent).toBe("128K ctx");
    fireEvent.click(trigger);
    expect(screen.getByText("128K")).toBeTruthy();
    expect(screen.getAllByText(/add key/i).length).toBeGreaterThanOrEqual(1);
  });

  it("displays runtime-detected context windows for local providers and refreshes catalog on open", () => {
    const refreshProvidersSpy = vi.fn(async () => {});
    useAppStore.setState({
      selectedProvider: "ollama",
      selectedModel: "llama3.3:70b",
      refreshProviders: refreshProvidersSpy,
      runtimeContextWindows: {
        "ollama:llama3.3:70b": { contextWindow: 32768 },
      },
      providers: [
        {
          id: "ollama",
          name: "Ollama",
          description: "Local Ollama",
          free: true,
          requiresKey: false,
          models: [
            { id: "llama3.3:70b", name: "Llama 3.3 70B" },
          ],
        },
      ],
    });

    render(<ModelSelector />);
    expect(screen.getByTestId("selected-model-context").textContent).toBe("33K ctx");

    const trigger = screen.getByRole("button", { name: /select provider/i });
    fireEvent.click(trigger);

    expect(refreshProvidersSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText("33K")).toBeTruthy();
  });
});
