// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { ModelSelector } from "./model-selector";
import { useAppStore } from "@/stores/app-store";

afterEach(cleanup);

describe("ModelSelector", () => {
  beforeEach(() => {
    useAppStore.setState({
      language: "en",
      selectedProvider: "openai",
      selectedModel: "gpt-4o",
      providers: [
        {
          id: "openai",
          name: "OpenAI",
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
    fireEvent.click(trigger);
    expect(screen.getByText("128K")).toBeTruthy();
    expect(screen.getAllByText(/add key/i).length).toBeGreaterThanOrEqual(1);
  });
});
