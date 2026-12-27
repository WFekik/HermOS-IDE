// @vitest-environment jsdom
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  toastInfo: vi.fn(),
  toastLoading: vi.fn((_msg: string) => "toast-id"),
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
      success: (msg: string) => mocks.toastSuccess(msg),
      error: (msg: string) => mocks.toastError(msg),
      info: (msg: string) => mocks.toastInfo(msg),
      loading: (msg: string) => mocks.toastLoading(msg),
      dismiss: (id?: string | number) => mocks.toastDismiss(id),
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

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");

async function flushMicrotasks() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function advanceTimers(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function restoreClipboard() {
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
  } else {
    delete (navigator as any).clipboard;
  }
}

describe("ProvidersTab GitHub Copilot Device Flow UI", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    mocks.toastLoading.mockReturnValue("toast-id");
    mocks.refreshProviderKeys.mockResolvedValue(undefined);
    mocks.refreshProviders.mockResolvedValue(undefined);
    mocks.apiPatch.mockResolvedValue({});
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
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.restoreAllMocks();
    restoreClipboard();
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
    await flushMicrotasks();

    expect(screen.getByText("CODE-9876")).toBeTruthy();
    expect(screen.getByRole("link", { name: /copilot_open_github/i }).getAttribute("href")).toBe(
      "https://github.com/login/device",
    );

    fireEvent.click(screen.getByRole("button", { name: /copy/i }));
    await flushMicrotasks();
    expect(writeText).toHaveBeenCalledWith("CODE-9876");

    expect(mocks.apiPost).not.toHaveBeenCalledWith("/api/providers/copilot/poll", expect.anything());
    await advanceTimers(2000);

    expect(mocks.apiPost).toHaveBeenCalledWith("/api/providers/copilot/poll", {
      deviceCode: "dev_abc",
    });
    expect(mocks.apiPost).toHaveBeenCalledWith("/api/providers/models", {
      provider: "github-copilot",
    });
    expect(mocks.refreshProviderKeys).toHaveBeenCalledTimes(1);
    expect(mocks.refreshProviders).toHaveBeenCalledTimes(1);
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
    await flushMicrotasks();

    expect(mocks.apiPost).toHaveBeenCalledWith("/api/providers/copilot/device", {
      enterpriseDomain: "acme.ghe.com",
    });

    await advanceTimers(2000);
    expect(screen.getByRole("alert").textContent).toMatch(/copilot_auth_denied/i);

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
    await flushMicrotasks();

    expect(mocks.saveProviderKey).toHaveBeenCalledWith({
      provider: "github-copilot",
      apiKey: "ghu_manual_token",
      baseUrl: "https://acme.ghe.com",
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
    await flushMicrotasks();

    expect(screen.getByText("BAD-0001")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /copilot_open_github/i })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
    fireEvent.click(screen.getByRole("button", { name: /copilot_sign_in_github/i }));
    await flushMicrotasks();

    expect(screen.getByText("LOC-0002")).toBeTruthy();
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
    vi.resetAllMocks();
    mocks.toastLoading.mockReturnValue("toast-id");
    mocks.refreshProviderKeys.mockResolvedValue(undefined);
    mocks.refreshProviders.mockResolvedValue(undefined);
    mocks.apiPatch.mockResolvedValue({});
    mocks.providerKeys = [];
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
    cleanup();
    vi.restoreAllMocks();
    restoreClipboard();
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

  it("runs Kilo device flow UI and fetches models on authorization", async () => {
    vi.useFakeTimers();
    mocks.providers = [
      {
        id: "kilo",
        name: "Kilo Gateway",
        description: "Free Kilo models",
        requiresKey: true,
        free: true,
        baseUrl: "https://api.kilo.ai/api/gateway",
        models: [],
      },
    ];
    mocks.apiPost
      .mockResolvedValueOnce({
        flowId: "kilo_flow_1234567890123456",
        userCode: "KILO-1234",
        verificationUrl: "https://kilo.ai/device?code=KILO-1234",
        expiresIn: 600,
        interval: 2,
      })
      .mockResolvedValueOnce({ status: "authorized" })
      .mockResolvedValueOnce({ models: [{ id: "kilo-auto/free" }] });

    render(<ProvidersTab />);
    fireEvent.click(screen.getByRole("button", { name: /kilo_sign_in/i }));
    await flushMicrotasks();

    expect(screen.getByText("KILO-1234")).toBeTruthy();
    expect(mocks.apiPost).toHaveBeenCalledWith("/api/providers/kilo/device", {});
    expect(mocks.apiPost).not.toHaveBeenCalledWith(
      "/api/providers/kilo/poll",
      expect.objectContaining({ code: expect.anything() }),
    );
    expect(screen.getByRole("link", { name: /kilo_open/i }).getAttribute("href")).toBe(
      "https://kilo.ai/device?code=KILO-1234",
    );

    await advanceTimers(2000);
    expect(mocks.apiPost).toHaveBeenCalledWith("/api/providers/kilo/poll", {
      flowId: "kilo_flow_1234567890123456",
    });
    expect(mocks.refreshProviderKeys).toHaveBeenCalledTimes(1);
    expect(mocks.refreshProviders).toHaveBeenCalledTimes(1);
    expect(mocks.apiPost).toHaveBeenCalledWith("/api/providers/models", { provider: "kilo" });
  });

  it("retries transient Kilo poll failures with bounded backoff until authorization", async () => {
    vi.useFakeTimers();
    mocks.providers = [
      {
        id: "kilo",
        name: "Kilo Gateway",
        description: "Free Kilo models",
        requiresKey: true,
        free: true,
        baseUrl: "https://api.kilo.ai/api/gateway",
        models: [],
      },
    ];
    mocks.apiPost
      .mockResolvedValueOnce({
        flowId: "kilo_flow_1234567890123456",
        userCode: "KILO-RETRY",
        verificationUrl: "https://kilo.ai/device",
        expiresIn: 600,
        interval: 2,
      })
      .mockRejectedValueOnce(new Error("temporary network failure"))
      .mockRejectedValueOnce(new Error("temporary network failure"))
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "authorized" })
      .mockResolvedValueOnce({ models: [] });

    render(<ProvidersTab />);
    fireEvent.click(screen.getByRole("button", { name: /kilo_sign_in/i }));
    await flushMicrotasks();

    const pollCalls = () => mocks.apiPost.mock.calls.filter(([path]) => path === "/api/providers/kilo/poll");

    await advanceTimers(2000);
    expect(pollCalls()).toHaveLength(1);
    expect(screen.getByText("KILO-RETRY")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    await advanceTimers(3999);
    expect(pollCalls()).toHaveLength(1);
    await advanceTimers(1);
    expect(pollCalls()).toHaveLength(2);

    await advanceTimers(7999);
    expect(pollCalls()).toHaveLength(2);
    await advanceTimers(1);
    expect(pollCalls()).toHaveLength(3);

    await advanceTimers(2000);
    expect(pollCalls()).toHaveLength(4);
    expect(mocks.apiPost).toHaveBeenCalledWith("/api/providers/models", { provider: "kilo" });
    expect(mocks.refreshProviderKeys).toHaveBeenCalledTimes(1);
    expect(mocks.refreshProviders).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("KILO-RETRY")).toBeNull();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("starts OpenRouter OAuth PKCE flow and fetches models once authorized", async () => {
    vi.useFakeTimers();
    const openSpy = vi.spyOn(window, "open").mockReturnValue({} as Window);
    mocks.providers = [
      {
        id: "openrouter",
        name: "OpenRouter",
        description: "OpenRouter free models",
        requiresKey: true,
        free: true,
        baseUrl: "https://openrouter.ai/api/v1",
        models: [],
      },
    ];
    mocks.apiPost
      .mockResolvedValueOnce({
        state: "state_token_1234567890",
        authUrl: "https://openrouter.ai/auth?callback_url=http%3A%2F%2Flocalhost%3A3000",
        expiresIn: 600,
      })
      .mockResolvedValueOnce({ status: "authorized" })
      .mockResolvedValueOnce({ models: [{ id: "vendor/model:free" }] });

    render(<ProvidersTab />);
    fireEvent.click(screen.getByRole("button", { name: /openrouter_sign_in/i }));
    await flushMicrotasks();

    expect(openSpy).toHaveBeenCalled();
    expect(screen.getByRole("link", { name: /openrouter_reopen/i })).toBeTruthy();
    expect(screen.queryByText("openrouter_popup_blocked")).toBeNull();

    await advanceTimers(2000);
    expect(mocks.refreshProviderKeys).toHaveBeenCalledTimes(1);
    expect(mocks.refreshProviders).toHaveBeenCalledTimes(1);
    expect(mocks.apiPost).toHaveBeenCalledWith("/api/providers/models", { provider: "openrouter" });
  });

  it("shows a popup-blocker hint, retries transient OpenRouter poll failures, and terminates on error status", async () => {
    vi.useFakeTimers();
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    mocks.providers = [
      {
        id: "openrouter",
        name: "OpenRouter",
        description: "OpenRouter free models",
        requiresKey: true,
        free: true,
        baseUrl: "https://openrouter.ai/api/v1",
        models: [],
      },
    ];
    mocks.apiPost
      .mockResolvedValueOnce({
        state: "state_token_1234567890",
        authUrl: "https://openrouter.ai/auth?callback_url=http%3A%2F%2Flocalhost%3A3000",
        expiresIn: 600,
      })
      .mockRejectedValueOnce(new Error("temporary network failure"))
      .mockResolvedValueOnce({ status: "error", error: "OpenRouter authorization failed." });

    render(<ProvidersTab />);
    fireEvent.click(screen.getByRole("button", { name: /openrouter_sign_in/i }));
    await flushMicrotasks();

    expect(openSpy).toHaveBeenCalled();
    expect(screen.getByText("openrouter_popup_blocked")).toBeTruthy();

    await advanceTimers(2000);
    expect(mocks.apiPost).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("link", { name: /openrouter_reopen/i })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    await advanceTimers(4000);
    expect(mocks.apiPost).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("alert").textContent).toContain("OpenRouter authorization failed.");
    expect(screen.queryByRole("link", { name: /openrouter_reopen/i })).toBeNull();
  });

  it("associates fallback API key labels with inputs for Kilo and OpenRouter", () => {
    mocks.providers = [
      {
        id: "kilo",
        name: "Kilo Gateway",
        description: "Free Kilo models",
        requiresKey: true,
        free: true,
        baseUrl: "https://api.kilo.ai/api/gateway",
        models: [],
      },
      {
        id: "openrouter",
        name: "OpenRouter",
        description: "OpenRouter free models",
        requiresKey: true,
        free: true,
        baseUrl: "https://openrouter.ai/api/v1",
        models: [],
      },
    ];

    render(<ProvidersTab />);
    const toggles = screen.getAllByRole("button", { name: /oauth_use_api_key_instead/i });
    expect(toggles).toHaveLength(2);
    toggles.forEach((toggle) => fireEvent.click(toggle));

    const keyInputs = screen.getAllByLabelText("api_key_required");
    expect(keyInputs).toHaveLength(2);
    expect(keyInputs.map((input) => input.id)).toEqual(["key-kilo", "key-openrouter"]);
  });
});
