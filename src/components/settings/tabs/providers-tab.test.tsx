// @vitest-environment jsdom
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ProviderInfo, ProviderKeyDTO } from "@/lib/types";

const mocks = vi.hoisted(() => ({
  apiPost: vi.fn(),
  apiPatch: vi.fn(),
  saveProviderKey: vi.fn(),
  removeProviderKey: vi.fn(),
  testProviderKey: vi.fn(),
  refreshProviderKeys: vi.fn(),
  refreshProviders: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastLoading: vi.fn(() => "toast-id"),
  toastDismiss: vi.fn(),
  providerKeys: [] as ProviderKeyDTO[],
  providers: [] as ProviderInfo[],
}));

vi.mock("@/lib/api-client", () => ({
  apiPost: (...args: unknown[]) => mocks.apiPost(...args),
  apiPatch: (...args: unknown[]) => mocks.apiPatch(...args),
}));

vi.mock("@/hooks/use-translation", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    language: "en",
    isRtl: false,
  }),
}));

vi.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => mocks.toastSuccess(...args),
    error: (...args: unknown[]) => mocks.toastError(...args),
    loading: (...args: unknown[]) => mocks.toastLoading(...args),
    dismiss: (...args: unknown[]) => mocks.toastDismiss(...args),
  },
}));

vi.mock("@/components/settings/provider-models", () => ({
  ProviderModels: ({ provider }: { provider: string }) => (
    <div data-testid={`provider-models-${provider}`}>models</div>
  ),
}));

vi.mock("@/stores/app-store", () => {
  const storeState = () => ({
    providers: mocks.providers,
    providerKeys: mocks.providerKeys,
    saveProviderKey: mocks.saveProviderKey,
    removeProviderKey: mocks.removeProviderKey,
    testProviderKey: mocks.testProviderKey,
    refreshProviderKeys: mocks.refreshProviderKeys,
    refreshProviders: mocks.refreshProviders,
  });
  const useAppStore = (selector: (s: ReturnType<typeof storeState>) => unknown) =>
    selector(storeState());
  useAppStore.getState = storeState;
  return { useAppStore };
});

import { ProvidersTab } from "./providers-tab";

describe("ProvidersTab GitHub Copilot Device Flow UI", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.providers = [
      {
        id: "github-copilot",
        name: "GitHub Copilot",
        description: "Connect Copilot",
        requiresKey: true,
        baseUrl: "https://api.individual.githubcopilot.com",
        models: [],
      },
    ];
    mocks.providerKeys = [];
    mocks.refreshProviderKeys.mockResolvedValue(undefined);
    mocks.refreshProviders.mockResolvedValue(undefined);
    mocks.apiPatch.mockResolvedValue({});
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it("runs device flow UI, copies user code, polls until authorized, and fetches models", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    mocks.apiPost
      .mockResolvedValueOnce({
        deviceCode: "dev_abc",
        userCode: "CODE-9876",
        verificationUri: "https://github.com/login/device",
        expiresIn: 900,
        interval: 2,
      })
      .mockResolvedValueOnce({ status: "authorized" })
      .mockResolvedValueOnce({ models: [{ id: "claude-sonnet-4", contextWindow: 200000 }] });

    render(<ProvidersTab />);

    fireEvent.click(screen.getByRole("button", { name: /copilot_sign_in_github/i }));

    await waitFor(() => {
      expect(screen.getByText("CODE-9876")).toBeTruthy();
    });
    expect(screen.getByRole("link", { name: /copilot_open_github/i }).getAttribute("href")).toBe(
      "https://github.com/login/device",
    );

    fireEvent.click(screen.getByRole("button", { name: /copy/i }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("CODE-9876");
    });

    await waitFor(
      () => {
        expect(mocks.apiPost).toHaveBeenCalledWith("/api/providers/copilot/poll", {
          deviceCode: "dev_abc",
        });
      },
      { timeout: 3500 },
    );

    await waitFor(() => {
      expect(mocks.refreshProviderKeys).toHaveBeenCalled();
      expect(mocks.refreshProviders).toHaveBeenCalled();
    });
  });

  it("shows alert banner on denied authorization and supports Enterprise + PAT fallback with aria-expanded", async () => {
    mocks.apiPost
      .mockResolvedValueOnce({
        deviceCode: "dev_ent",
        userCode: "ENT-1111",
        verificationUri: "https://acme.ghe.com/login/device",
        expiresIn: 900,
        interval: 2,
        enterpriseDomain: "acme.ghe.com",
      })
      .mockResolvedValueOnce({ status: "denied" });

    render(<ProvidersTab />);

    const entToggle = screen.getByRole("button", { name: /copilot_enterprise_domain/i });
    expect(entToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(entToggle);
    expect(entToggle.getAttribute("aria-expanded")).toBe("true");

    fireEvent.change(screen.getByLabelText(/copilot_enterprise_domain_label/i), {
      target: { value: "acme.ghe.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: /copilot_sign_in_github/i }));

    await waitFor(() => {
      expect(mocks.apiPost).toHaveBeenCalledWith("/api/providers/copilot/device", {
        enterpriseDomain: "acme.ghe.com",
      });
    });

    await waitFor(
      () => {
        expect(screen.getByRole("alert").textContent).toMatch(/copilot_auth_denied/i);
      },
      { timeout: 3500 },
    );

    const tokenToggle = screen.getByRole("button", { name: /copilot_use_token_instead/i });
    expect(tokenToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(tokenToggle);
    expect(tokenToggle.getAttribute("aria-expanded")).toBe("true");

    fireEvent.change(screen.getByLabelText(/copilot_token_label/i), {
      target: { value: "ghu_manual_token" },
    });
    fireEvent.change(screen.getByLabelText(/copilot_enterprise_host_label/i), {
      target: { value: "acme.ghe.com" },
    });
    mocks.apiPost.mockResolvedValueOnce({ models: [] });
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() => {
      expect(mocks.saveProviderKey).toHaveBeenCalledWith({
        provider: "github-copilot",
        apiKey: "ghu_manual_token",
        baseUrl: "https://acme.ghe.com",
      });
    });
  });

  it("blocks unsafe verificationUri schemes and allows loopback http or https", async () => {
    mocks.apiPost
      .mockResolvedValueOnce({
        deviceCode: "dev_bad",
        userCode: "BAD-0001",
        verificationUri: "javascript:alert(1)",
        expiresIn: 900,
        interval: 60,
      })
      .mockResolvedValueOnce({
        deviceCode: "dev_local",
        userCode: "LOC-0002",
        verificationUri: "http://127.0.0.1:8080/device",
        expiresIn: 900,
        interval: 60,
      });

    render(<ProvidersTab />);
    fireEvent.click(screen.getByRole("button", { name: /copilot_sign_in_github/i }));

    await waitFor(() => {
      expect(screen.getByText("BAD-0001")).toBeTruthy();
    });
    expect(screen.queryByRole("link", { name: /copilot_open_github/i })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
    fireEvent.click(screen.getByRole("button", { name: /copilot_sign_in_github/i }));

    await waitFor(() => {
      expect(screen.getByText("LOC-0002")).toBeTruthy();
    });
    expect(screen.getByRole("link", { name: /copilot_open_github/i }).getAttribute("href")).toBe(
      "http://127.0.0.1:8080/device",
    );
  });

  it("renders ProviderActions and ProviderModels when connected", () => {
    mocks.providerKeys = [
      {
        provider: "github-copilot",
        hasKey: true,
        keyHint: "••••9876",
        isActive: true,
      },
    ];
    render(<ProvidersTab />);
    expect(screen.getByTestId("provider-models-github-copilot")).toBeTruthy();
    expect(screen.getByRole("button", { name: /test_connection/i })).toBeTruthy();
  });
});

describe("ProvidersTab Offline & Local Providers UX", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.providerKeys = [];
    mocks.refreshProviderKeys.mockResolvedValue(undefined);
    mocks.refreshProviders.mockResolvedValue(undefined);
    mocks.apiPatch.mockResolvedValue({});
  });

  afterEach(() => {
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
    cleanup();
  });

  it("shows offline banner when navigator.onLine is false and badges local providers", () => {
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    mocks.providers = [
      {
        id: "ollama",
        name: "Ollama (local)",
        description: "Local models",
        requiresKey: false,
        free: true,
        baseUrl: "http://localhost:11434/v1",
        models: [],
      },
      {
        id: "openai",
        name: "OpenAI",
        description: "Cloud models",
        requiresKey: true,
        baseUrl: "https://api.openai.com/v1",
        models: [],
      },
    ];

    render(<ProvidersTab />);
    expect(screen.getByRole("status").textContent).toContain("offline_mode_banner");
    expect(screen.getAllByText("badge_local")).toHaveLength(1);
  });

  it("allows saving a local custom OpenAI-compatible provider without entering an API key", async () => {
    mocks.providers = [
      {
        id: "custom",
        name: "Custom (OpenAI-compatible)",
        description: "Custom endpoint",
        requiresKey: true,
        baseUrl: "",
        models: [],
      },
    ];
    mocks.apiPost.mockResolvedValue({ ok: true, models: [{ id: "qwen2.5-coder" }] });

    render(<ProvidersTab />);
    const baseInput = screen.getByLabelText("base_url");
    fireEvent.change(baseInput, { target: { value: "http://127.0.0.1:8080/v1" } });

    expect(screen.getByText("badge_local")).toBeTruthy();
    expect(screen.getByLabelText("api_key_optional")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() => {
      expect(mocks.saveProviderKey).toHaveBeenCalledWith({
        provider: "custom",
        apiKey: "not-needed",
        baseUrl: "http://127.0.0.1:8080/v1",
      });
    });
    expect(mocks.toastError).not.toHaveBeenCalled();
  });
});
