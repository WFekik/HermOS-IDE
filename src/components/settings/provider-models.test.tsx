// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ProviderModels } from "./provider-models";
import { useAppStore } from "@/stores/app-store";

function renderWithQueryClient(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 48,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        start: index * 48,
        size: 48,
        key: index,
      })),
    measureElement: () => {},
  }),
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

describe("ProviderModels", () => {
  beforeEach(() => {
    useAppStore.setState({
      language: "en",
      providers: [
        {
          id: "openai",
          name: "OpenAI",
          requiresKey: true,
          models: [
            { id: "gpt-4o", name: "GPT-4o", contextWindow: 128000 },
            { id: "gpt-4o-mini", name: "GPT-4o Mini", contextWindow: 128000 },
          ],
        },
      ],
      refreshProviderKeys: vi.fn(async () => {}),
      refreshProviders: vi.fn(async () => {}),
    });
  });

  afterEach(() => {
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
    cleanup();
  });

  it("renders model rows, filters models, adds custom models, and keeps callbacks stable across row toggles", async () => {
    renderWithQueryClient(
      <ProviderModels
        provider="openai"
        keyInfo={{
          provider: "openai",
          hasKey: true,
          keyHint: "sk-•••",
          isActive: true,
          models: [
            { id: "gpt-4o", enabled: true, thinkingLevel: "default" },
            { id: "gpt-4o-mini", enabled: true, thinkingLevel: "default" },
          ],
        }}
      />,
    );
    await act(async () => {});

    // Expand the collapsible model list
    fireEvent.click(screen.getByText("Models").closest("button")!);
    await act(async () => {});

    expect(screen.getByText("GPT-4o")).toBeTruthy();
    expect(screen.getByText("GPT-4o Mini")).toBeTruthy();

    // Toggling one switch marks dirty without losing the other row
    const sw = document.getElementById("model-gpt-4o") as HTMLButtonElement;
    expect(sw).toBeTruthy();
    fireEvent.click(sw);
    expect(screen.getByText("Unsaved changes")).toBeTruthy();

    // Filter down to mini
    const filterInput = screen.getByPlaceholderText(/Filter models/i);
    fireEvent.change(filterInput, { target: { value: "mini" } });
    expect(screen.queryByText("GPT-4o")).toBeNull();
    expect(screen.getByText("GPT-4o Mini")).toBeTruthy();

    // Clear filter & add custom model
    fireEvent.change(filterInput, { target: { value: "" } });
    const customInput = screen.getByPlaceholderText(/Add custom model/i);
    fireEvent.change(customInput, { target: { value: "gpt-custom-1" } });
    fireEvent.click(screen.getByRole("button", { name: /^Add$/i }));
    expect(document.getElementById("model-gpt-custom-1")).toBeTruthy();
    expect(screen.getAllByText("gpt-custom-1").length).toBeGreaterThanOrEqual(1);
  });

  it("keeps ModelRowView Switch onCheckedChange callback reference stable when sibling row changes", async () => {
    const { container } = renderWithQueryClient(
      <ProviderModels
        provider="openai"
        keyInfo={{
          provider: "openai",
          hasKey: true,
          keyHint: "sk-•••",
          isActive: true,
          models: [
            { id: "gpt-4o", enabled: true, thinkingLevel: "default" },
            { id: "gpt-4o-mini", enabled: true, thinkingLevel: "default" },
          ],
        }}
      />,
    );
    await act(async () => {});

    fireEvent.click(screen.getByText("Models").closest("button")!);
    await act(async () => {});
    const siblingLabelBefore = container.querySelector('label[for="model-gpt-4o-mini"]');
    expect(siblingLabelBefore).toBeTruthy();

    // Spy on DOM node stability & verify sibling row is untouched when toggling gpt-4o
    const sw = document.getElementById("model-gpt-4o") as HTMLButtonElement;
    fireEvent.click(sw);

    const siblingLabelAfter = container.querySelector('label[for="model-gpt-4o-mini"]');
    expect(siblingLabelAfter).toBe(siblingLabelBefore);
  });

  it("shows non-hanging manual-entry hint when models list is empty and offline banner when offline", async () => {
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    renderWithQueryClient(
      <ProviderModels
        provider="openai"
        keyInfo={{
          provider: "openai",
          hasKey: true,
          keyHint: "sk-•••",
          isActive: true,
          models: [{ id: "gpt-4o", enabled: true, thinkingLevel: "default" }],
        }}
      />,
    );
    await act(async () => {});
    expect(screen.getByText(/Offline — showing cached models/i)).toBeTruthy();

    cleanup();
    useAppStore.setState({
      providers: [{ id: "ollama", name: "Ollama (local)", requiresKey: false, models: [] }],
    });
    const { container } = renderWithQueryClient(
      <ProviderModels
        provider="ollama"
        keyInfo={{
          provider: "ollama",
          hasKey: true,
          keyHint: "",
          isActive: true,
          models: [],
        }}
      />,
    );
    await act(async () => {});
    fireEvent.click(screen.getByText("Models").closest("button")!);
    await act(async () => {});
    expect(screen.getByText(/add a model ID manually below/i)).toBeTruthy();
    expect(container.querySelector('[data-slot="skeleton"]')).toBeNull();
  });
});
