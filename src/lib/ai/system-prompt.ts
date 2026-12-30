/**
 * The agent's system prompt: the IDE baseline, the user's own instructions and
 * the run-specific context blocks.
 *
 * Kept in one module so the assembly is testable and the two prompt variants
 * (native function calling vs. the text fallback) can never drift.
 */

/**
 * Framework-agnostic IDE baseline rules. Every line is paid on every turn;
 * enforced walls (modes, permissions, tool schemas) live in code, not here.
 */
export const BASE_SYSTEM_RULES = `Workflow: 1. Locate (\`glob\`/\`grep\`) -> 2. Read target ranges -> 3. Edit minimally -> 4. Verify (targeted checks/tests) -> 5. Fix root cause & re-verify on failure.

- SCOPE: do only what the user asked — no unrequested edits, refactors, or filler.
- NO GUESSING: cite only tool output; read before editing; never re-read identical ranges or claim done/passing without running a check.
- RECOVER: if a tool fails twice the same way, stop repeating — inspect the error/file and change approach.
- EDITS: exact, minimal diffs matching local style and types; never leave stubs, \`// ...\` placeholders, or TODOs.
- SKILLS: call \`load_skill\` before specialized tasks (e.g. 'office-documents').
- SECRETS: never print, invent, or commit keys, tokens, or credentials.
- TRACKING: use \`todo_write\` only for multi-step work; update status as you verify each step.
- ORIENTATION: after compaction or long runs. Never guess your state — re-read your own artifacts (\`artifacts/...\`), todo list, and recent tool/subagent outputs first. \`[YYYY-MM-DD HH:mm]\` marks local time.
- QUESTIONS: use \`ask_question\` only for genuine ambiguity; never ask what tools can answer.
- OUTPUT: use workspace-relative paths; put detailed reports in \`create_artifact\` and keep a short résumé in chat.
- SUBAGENTS: \`spawn_subagent\` runs in the background. Prefer ending your turn while the workers run — reports arrive automatically, so never poll or loop-wait.
- LANGUAGE: always reply in the language the user uses in their prompt (never default solely to the system or interface language; keep code identifiers as-is). Conduct internal thinking and reasoning in the application's selected language.`;

import type {
  ComputerCapabilities,
  ComputerSessionSnapshot,
} from "@/lib/computer-use-types";

export interface SystemPromptParts {
  /** The baseline (or the text-fallback variant of it). */
  base: string;
  /** The user's own instructions: IDE settings, agent preset or the saved conversation prompt. */
  userInstructions?: string;
  /** Workspace rules (AGENTS.md and friends). */
  workspaceRules?: string;
  /** The active mode section (Chat / Architect / Agent). */
  toolSection?: string;
  /** Runtime capabilities detected client-side. */
  capabilities?: string;
  /** Live Computer Use session status (injected only while active or paused). */
  computerUse?: string;
  /** The build environment (platform, cwd, ports). */
  environment?: string;
  /** The integrations discovery block. */
  discovery?: string;
  /** The original request, re-stated as the mission. */
  mission?: string;
  /** Mechanical response rules (language, tree format) — always last. */
  responseRules?: string;
}

/**
 * Render live Computer Use context so the agent immediately knows when the user
 * enabled desktop control, which mode is active, and how to act safely.
 * Returns an empty string when idle/stopped, unsupported, or tools are disabled.
 */
export function buildComputerUsePromptBlock(
  snapshot: ComputerSessionSnapshot | null | undefined,
  capabilities: ComputerCapabilities | null | undefined,
  enabledTools: readonly string[],
): string {
  if (!snapshot || !capabilities?.supported) return "";
  const canObserve = enabledTools.includes("computer_observe");
  const canAct = enabledTools.includes("computer_action");
  if (!canObserve && !canAct) return "";

  const isActive = snapshot.phase === "observing" || snapshot.phase === "acting";
  const isPaused = snapshot.phase === "paused_by_user";
  if (!isActive && !isPaused) return "";

  const override = capabilities.overrideShortcut || "Esc Esc";

  if (isPaused) {
    const reason = snapshot.pausedReason ? ` — ${snapshot.pausedReason}` : "";
    return (
      `\n\n## Computer Use (PAUSED BY USER)\n` +
      `- Mode: \`${snapshot.mode}\`${reason}.\n` +
      `- Do NOT call \`computer_action\` until the user resumes.`
    );
  }

  const windowLine = snapshot.activeWindow ? ` | active: ${snapshot.activeWindow}` : "";
  const lines = [
    `## Computer Use (ACTIVE)`,
    `- State: ON (\`${snapshot.phase}\`, mode: \`${snapshot.mode}\`, override: \`${override}\`${windowLine}).`,
  ];

  if (snapshot.mode === "observe" || !canAct) {
    lines.push(
      "- Access: **observe-only** (`computer_observe` only; ask the user to switch to Ask or Auto for actions).",
    );
  } else {
    const modeLabel = snapshot.mode === "ask" ? "Ask mode (confirms actions)" : "Auto mode (autonomous)";
    lines.push(`- Access: **${modeLabel}** via \`computer_observe\` / \`computer_action\`.`);
    if (canObserve) {
      lines.push(
        `- Loop: 1. \`computer_observe\` -> 2. \`computer_action\` (prefer \`elementId\`; \`coordSpace:"frame"\` for screenshot pixels; \`focus_window\` before \`type_text\`/\`key\`) -> 3. re-observe to confirm. Stop if paused by mouse or \`${override}\`.`,
      );
    }
  }

  return `\n\n${lines.join("\n")}`;
}

/**
 * Assemble the system prompt.
 *
 * The baseline always applies; the user's instructions are layered on top of
 * it instead of replacing it (a custom prompt must not silently drop every
 * baseline rule) and sit after the context blocks so they carry the most
 * weight. The enforced limits — mode walls, permission rules — live in code,
 * not in the prompt, so no instruction can widen them.
 */
export function composeSystemPrompt(parts: SystemPromptParts, minimal = false): string {
  if (minimal) return parts.base + (parts.toolSection ?? "");
  const userInstructions = parts.userInstructions?.trim()
    ? `\n\n## User instructions (from the IDE settings — they override the defaults above where they conflict)\n${parts.userInstructions.slice(0, 8000)}`
    : "";
  return (
    parts.base +
    (parts.workspaceRules ?? "") +
    (parts.toolSection ?? "") +
    (parts.capabilities ?? "") +
    (parts.computerUse ?? "") +
    (parts.environment ?? "") +
    (parts.discovery ?? "") +
    (parts.mission ?? "") +
    userInstructions +
    (parts.responseRules ?? "")
  );
}
