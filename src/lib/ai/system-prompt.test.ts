import { describe, it, expect } from "vitest";
import {
  BASE_SYSTEM_RULES,
  buildComputerUsePromptBlock,
  composeSystemPrompt,
} from "./system-prompt";

describe("system prompt composition", () => {
  const parts = {
    base: "BASE",
    workspaceRules: "\n\n## Workspace rules\nRULES",
    toolSection: "\n\n## Mode: Agent\nTOOLS",
    capabilities: "\n\n## Capabilities\nCAPS",
    environment: "\n\n## Build Environment\nENV",
    discovery: "\n\n## Integrations\nDISC",
    mission: "\n\n## Original Request (Mission)\nMISSION",
    responseRules: "\n\n## Response Rules\nLANG",
  };

  it("keeps the baseline even when the user set their own instructions", () => {
    const prompt = composeSystemPrompt({ ...parts, userInstructions: "Always answer in French." });
    expect(prompt).toContain("BASE");
    expect(prompt).toContain("Always answer in French.");
  });

  it("places the user's instructions after the context blocks so they carry the weight", () => {
    const prompt = composeSystemPrompt({ ...parts, userInstructions: "USER" });
    expect(prompt.indexOf("USER")).toBeGreaterThan(prompt.indexOf("MISSION"));
    expect(prompt.indexOf("USER")).toBeLessThan(prompt.indexOf("LANG"));
    expect(prompt).toContain("they override the defaults above where they conflict");
  });

  it("keeps the response rules last — they are mechanical", () => {
    const prompt = composeSystemPrompt({ ...parts, userInstructions: "USER" });
    expect(prompt.trimEnd().endsWith("LANG")).toBe(true);
  });

  it("omits the user block when there are no user instructions", () => {
    const prompt = composeSystemPrompt(parts);
    expect(prompt).not.toContain("User instructions");
  });

  it("reduces to the base and the tool section in minimal mode", () => {
    const prompt = composeSystemPrompt({ ...parts, userInstructions: "USER" }, true);
    expect(prompt).toBe("BASE\n\n## Mode: Agent\nTOOLS");
  });

  it("states the subagent and reporting rules in the baseline", () => {
    // The agent must end its turn while workers run and keep the chat short.
    expect(BASE_SYSTEM_RULES).toContain("Prefer ending your turn while the workers run");
    expect(BASE_SYSTEM_RULES).toContain("never poll or loop-wait");
    expect(BASE_SYSTEM_RULES).toContain("create_artifact");
    expect(BASE_SYSTEM_RULES).toContain("résumé");
    expect(BASE_SYSTEM_RULES).toContain("always reply in the language the user uses in their prompt");
    // Orientation: the agent must re-read its artifacts/todos instead of guessing state.
    expect(BASE_SYSTEM_RULES).toContain("ORIENTATION");
    expect(BASE_SYSTEM_RULES).toContain("re-read your own artifacts");
    expect(BASE_SYSTEM_RULES).toContain("Never guess your state");
    expect(BASE_SYSTEM_RULES).toContain("Conduct internal thinking and reasoning in the application's selected language");
    expect(BASE_SYSTEM_RULES).toContain("do only what the user asked");
    expect(BASE_SYSTEM_RULES).toContain("load_skill");
  });

  it("stays framework-agnostic", () => {
    expect(BASE_SYSTEM_RULES).not.toMatch(/Next\.js|React|Vite|Django/i);
  });

  it("injects live Computer Use context only when supported, enabled, and active or paused", () => {
    const supported = {
      supported: true,
      os: "windows",
      backend: "Local Win32 Host",
      screenCaptureSupported: true,
      inputInjectionSupported: true,
      windowListSupported: true,
      a11ySupported: true,
      virtualCursorSupported: false,
      overrideShortcut: "Esc Esc",
      permissions: { screen: true, accessibility: true, input: true },
    };
    const bothTools = ["computer_observe", "computer_action"];

    expect(
      buildComputerUsePromptBlock(
        { phase: "idle", mode: "ask", frameCount: 0, actionCount: 0 },
        supported,
        bothTools,
      ),
    ).toBe("");

    expect(
      buildComputerUsePromptBlock(
        { phase: "stopped", mode: "autonomous", frameCount: 0, actionCount: 0 },
        supported,
        bothTools,
      ),
    ).toBe("");

    expect(
      buildComputerUsePromptBlock(
        { phase: "observing", mode: "autonomous", frameCount: 0, actionCount: 0 },
        { ...supported, supported: false },
        bothTools,
      ),
    ).toBe("");

    expect(
      buildComputerUsePromptBlock(
        { phase: "observing", mode: "autonomous", frameCount: 0, actionCount: 0 },
        supported,
        [],
      ),
    ).toBe("");

    const activeAuto = buildComputerUsePromptBlock(
      { phase: "observing", mode: "autonomous", frameCount: 1, actionCount: 0, activeWindow: "Notepad" },
      supported,
      bothTools,
    );
    expect(activeAuto).toContain("## Computer Use (ACTIVE)");
    expect(activeAuto).toContain("Auto mode");
    expect(activeAuto).toContain("Notepad");
    expect(activeAuto).toContain("computer_observe");
    expect(activeAuto).toContain("computer_action");

    const observeOnly = buildComputerUsePromptBlock(
      { phase: "observing", mode: "observe", frameCount: 0, actionCount: 0 },
      supported,
      ["computer_observe"],
    );
    expect(observeOnly).toContain("observe-only");
    expect(observeOnly).not.toContain("Workflow:");

    const paused = buildComputerUsePromptBlock(
      { phase: "paused_by_user", mode: "ask", frameCount: 0, actionCount: 2, pausedReason: "User moved mouse." },
      supported,
      bothTools,
    );
    expect(paused).toContain("## Computer Use (PAUSED BY USER)");
    expect(paused).toContain("User moved mouse.");
    expect(paused).toContain("Do NOT call `computer_action`");

    const composed = composeSystemPrompt({
      ...parts,
      computerUse: activeAuto,
    });
    expect(composed.indexOf("## Computer Use (ACTIVE)")).toBeGreaterThan(composed.indexOf("CAPS"));
    expect(composed.indexOf("## Computer Use (ACTIVE)")).toBeLessThan(composed.indexOf("ENV"));
  });
});
