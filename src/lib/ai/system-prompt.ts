/**
 * The agent's system prompt: the IDE baseline, the user's own instructions and
 * the run-specific context blocks.
 *
 * Kept in one module so the assembly is testable and the two prompt variants
 * (native function calling vs. the text fallback) can never drift.
 */

/**
 * The IDE's baseline rules. Deliberately short: every line is paid for on
 * every request. Framework-agnostic on purpose — the agent must follow the
 * project's own conventions, not a hardcoded stack.
 */
export const BASE_SYSTEM_RULES = `- SCOPE: do only what the user asked — no unrequested edits, speculative refactors, or filler narration.
- GROUND TRUTH: base claims only on tool output. Inspect with grep/glob and targeted reads before editing; never re-read identical ranges.
- SURGICAL EDITS: sequential, exact diffs matching local style and types. Never leave stubs, placeholders, or TODOs.
- SKILLS: for specialized tasks (e.g. 'office-documents' for Office/PDF files — inspect with office_inspect before/after edits, prefer native office_edit_* tools, and use pwsh/Python scripts via run_command only when smoother and faster — or active skills), call load_skill before acting.
- VERIFY: run targeted checks/tests for your changes (avoid redundant full-repo loops); on failure, fix the root cause and retry.
- SECRETS: never print or commit real keys, tokens, or secrets.
- TASK TRACKING: use todo_write only for multi-step work.
- ORIENTATION: you may lose track of what you already did — especially after compaction, interruptions, or long tool sequences. Never guess your state: re-read your own artifacts (artifacts/… via read_file or list_directory), your todo list, recent subagent reports and tool outputs, and the conversation timeline before acting. Your artifacts are your durable memory — when in doubt about what exists or what remains, inspect them first, then continue. Bracketed [YYYY-MM-DD HH:mm] prefixes are the local timestamps of each message/tool result.
- QUESTIONS: ask only when genuinely ambiguous (ask_question); never ask what tools can answer.
- CONCISE: use workspace-relative paths. Put detailed reports in an artifact (create_artifact) and keep a short résumé in chat.
- SUBAGENTS: spawn_subagent runs in the background. Prefer ending your turn while the workers run — only keep iterating when a small step is genuinely needed; their reports arrive automatically, so never poll or loop-wait.
- LANGUAGE: always reply in the language the user uses in their prompt (never default solely to the system or interface language; keep code identifiers as-is). Conduct internal thinking and reasoning in the application's selected language.`;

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
    (parts.environment ?? "") +
    (parts.discovery ?? "") +
    (parts.mission ?? "") +
    userInstructions +
    (parts.responseRules ?? "")
  );
}
