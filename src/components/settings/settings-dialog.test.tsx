// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { SettingsDialog } from "./settings-dialog";
import { useAppStore, DEFAULT_SYSTEM_PROMPT } from "@/stores/app-store";
import { DEFAULT_SOUND_SETTINGS } from "@/lib/sounds";
// @ts-ignore
import splashControlsJs from "../../../public/tauri-window-controls.js?raw";

const { playSoundMock } = vi.hoisted(() => ({ playSoundMock: vi.fn(() => true) }));
vi.mock("@/lib/sounds", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sounds")>();
  return {
    ...actual,
    playSound: playSoundMock,
  };
});

vi.mock("@/components/settings/permissions-settings", () => ({
  PermissionsSettings: () => null,
}));

vi.mock("@/components/settings/usage-settings", () => ({
  UsageSettings: () => null,
}));

vi.mock("@/components/settings/tabs/providers-tab", () => ({
  ProvidersTab: () => null,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SettingsDialog — Agent tools & macOS splash chrome", () => {
  beforeEach(() => {
    playSoundMock.mockClear();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    useAppStore.setState({
      language: "en",
      soundSettings: { ...DEFAULT_SOUND_SETTINGS, events: { ...DEFAULT_SOUND_SETTINGS.events } },
      selectedProvider: "openai",
      selectedModel: "gpt-4o",
      composerMode: "agent",
      systemPrompt: "You are helpful.",
      providers: [
        {
          id: "openai",
          name: "OpenAI",
          description: "OpenAI provider",
          free: false,
          requiresKey: true,
          models: [{ id: "gpt-4o", name: "GPT-4o" }],
        },
      ],
      mcpServers: [
        {
          id: "mcp-1",
          name: "github",
          transport: "stdio",
          status: "connected",
          tools: [{ name: "create_issue" }],
        } as never,
      ],
      plugins: [
        {
          id: "plg-1",
          name: "Formatter",
          type: "plugin",
          createdAt: new Date().toISOString(),
          version: "1.0.0",
          source: "local",
          enabled: true,
          manifest: { tools: [{ name: "format_repo" }] },
        },
      ],
      enabledTools: [],
    });
  });

  it("keeps builtin tools enabled when toggling an MCP tool from the default state", () => {
    render(
      <SettingsDialog
        open
        onOpenChange={vi.fn()}
        tab="agent"
        onTabChange={vi.fn()}
      />,
    );

    expect(screen.getByText(/Builtin \(/i)).toBeTruthy();
    expect(screen.getByText(/MCP \(1\)/i)).toBeTruthy();
    expect(screen.getByText(/Plugins \(1\)/i)).toBeTruthy();

    const mcpSwitch = document.getElementById("tool-mcp:mcp-1:create_issue");
    expect(mcpSwitch).toBeTruthy();
    fireEvent.click(mcpSwitch!);

    const updated = useAppStore.getState().enabledTools;
    expect(updated).toContain("read_file");
    expect(updated).toContain("edit_file");
    expect(updated).not.toContain("create_issue");
  });

  it("keeps custom instructions empty by default, supports custom input + clear, and filters tools", () => {
    expect(DEFAULT_SYSTEM_PROMPT).toBe("");
    useAppStore.setState({ systemPrompt: DEFAULT_SYSTEM_PROMPT });
    render(
      <SettingsDialog
        open
        onOpenChange={vi.fn()}
        tab="agent"
        onTabChange={vi.fn()}
      />,
    );

    const textarea = document.getElementById("sysprompt") as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    expect(textarea.value).toBe("");
    expect(screen.queryByText(/Reset to default/i)).toBeNull();

    fireEvent.change(textarea, { target: { value: "Use Python 3.12 and plain CSS." } });
    fireEvent.blur(textarea);
    expect(useAppStore.getState().systemPrompt).toBe("Use Python 3.12 and plain CSS.");

    fireEvent.click(screen.getByRole("button", { name: /^Clear$/i }));
    expect(useAppStore.getState().systemPrompt).toBe("");

    const filterInput = screen.getByLabelText(/Filter tools/i);
    fireEvent.change(filterInput, { target: { value: "create_issue" } });
    expect(screen.getByText(/MCP \(1\)/i)).toBeTruthy();
    expect(screen.queryByText(/Builtin \(/i)).toBeNull();

    // Empty-filter message when no tool matches
    fireEvent.change(filterInput, { target: { value: "definitely_no_such_tool" } });
    expect(screen.getByText(/No tools matching "definitely_no_such_tool"/i)).toBeTruthy();

    // Active nav button carries aria-current="page" and DialogTitle lives inside DialogContent
    const dialog = screen.getByRole("dialog");
    expect(dialog.contains(screen.getAllByText("Settings")[0])).toBe(true);
    const agentNavButtons = screen.getAllByRole("button", { name: /^Agent$/i });
    expect(agentNavButtons.some((b) => b.getAttribute("aria-current") === "page")).toBe(true);
  });

  it("validates custom redaction regex inline and shows accurate encryption key instructions without fake bun script", () => {
    render(
      <SettingsDialog
        open
        onOpenChange={vi.fn()}
        tab="security"
        onTabChange={vi.fn()}
      />,
    );

    const regexInput = document.getElementById("customRedactionRegex") as HTMLInputElement;
    expect(regexInput).toBeTruthy();
    fireEvent.change(regexInput, { target: { value: "[unclosed" } });
    expect(regexInput.getAttribute("aria-invalid")).toBe("true");
    fireEvent.change(regexInput, { target: { value: "CORP_[0-9]+" } });
    fireEvent.blur(regexInput);
    expect(regexInput.getAttribute("aria-invalid")).toBe("false");
    expect(useAppStore.getState().securitySettings.customRedactionRegex).toBe("CORP_[0-9]+");

    fireEvent.click(screen.getByRole("button", { name: /Rotate Master Key/i }));
    expect(screen.queryByText(/rotate-keys\.ts/)).toBeNull();
    expect(screen.getAllByText(/ENCRYPTION_KEY/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/\.secret_key/)).toBeTruthy();
  });

  it("switches light and dark palette editors cleanly in Appearance without fake preview code", () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    render(
      <SettingsDialog
        open
        onOpenChange={vi.fn()}
        tab="appearance"
        onTabChange={vi.fn()}
      />,
    );
    expect(screen.queryByText(/ideTheme/)).toBeNull();
    const paletteGroup = screen.getByRole("group", { name: /Theme palette editor/i });
    const lightBtn = paletteGroup.querySelector('button:first-child') as HTMLButtonElement;
    const darkBtn = screen.getByRole("button", { name: /Dark Theme/i });
    expect(lightBtn.getAttribute("aria-pressed")).toBe("true");
    expect(darkBtn.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(darkBtn);
    expect(darkBtn.getAttribute("aria-pressed")).toBe("true");
    expect(lightBtn.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getAllByText(/Dark Theme/i).length).toBeGreaterThanOrEqual(1);
  });

  it("does not unhide #chrome-mac on macOS in public/tauri-window-controls.js", () => {
    expect(splashControlsJs).not.toContain("macEl.removeAttribute");
  });

  it("exposes every context-governance knob, including the output reserve", () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    useAppStore.setState({
      contextConfig: {
        pruneProtectPercent: 20,
        compactionBufferPercent: 10,
        outputTokenCapPercent: 15,
        tailTurns: 2,
      },
    });
    render(
      <SettingsDialog
        open
        onOpenChange={vi.fn()}
        tab="context"
        onTabChange={vi.fn()}
      />,
    );

    expect(screen.getByText("Protection window (%)")).toBeTruthy();
    expect(screen.getByText("Compaction buffer (%)")).toBeTruthy();
    expect(screen.getByText("Output reserve (%)")).toBeTruthy();
    expect(screen.getByText("Tail turns")).toBeTruthy();

    const outputSlider = screen
      .getAllByRole("slider")
      .find((el) => el.getAttribute("aria-valuenow") === "15");
    expect(outputSlider).toBeTruthy();
    fireEvent.keyDown(outputSlider!, { key: "ArrowRight" });
    expect(screen.getByText("16%")).toBeTruthy();
  });

  it("toggles sound notification settings and previews chimes from Agent settings", () => {
    render(
      <SettingsDialog
        open
        onOpenChange={vi.fn()}
        tab="agent"
        onTabChange={vi.fn()}
      />,
    );

    const previewBtn = screen.getByRole("button", { name: /Preview sound Needs attention/i });
    fireEvent.click(previewBtn);
    expect(playSoundMock).toHaveBeenCalledWith(
      "attention",
      expect.objectContaining({ force: true }),
    );

    const subagentToggle = document.getElementById("sound-event-subagent_done");
    expect(subagentToggle).toBeTruthy();
    fireEvent.click(subagentToggle!);
    expect(useAppStore.getState().soundSettings.events.subagentDone).toBe(false);

    const unfocusedToggle = document.getElementById("sound-only-unfocused");
    expect(unfocusedToggle).toBeTruthy();
    fireEvent.click(unfocusedToggle!);
    expect(useAppStore.getState().soundSettings.onlyWhenUnfocused).toBe(true);

    const masterToggle = document.getElementById("sound-notifications-toggle");
    expect(masterToggle).toBeTruthy();
    fireEvent.click(masterToggle!);
    expect(useAppStore.getState().soundSettings.enabled).toBe(false);
  });
});
