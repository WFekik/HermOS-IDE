/**
 * @mention context expansion: file/folder/git/terminal/agent blocks with bounded sizes and prompt overrides.
 */
import path from "path";
import { promises as fsPromises } from "fs";
import { db } from "@/lib/db";
import type { ParsedMention } from "@/lib/mentions";
import {
  getActiveWorkspace,
  ensureDefaultWorkspace,
  readFileWs,
  safePath,
  getRunningCommand,
} from "@/lib/workspace";
import { gitStatus } from "@/lib/git";
import { loadSkillInstructions } from "@/lib/skills/loader";

/** Reads workspace rules and guidelines (AGENTS.md, GEMINI.md, .agents/rules/*.md) from root directory. */
export async function loadWorkspaceRules(rootDir?: string | null): Promise<string> {
  if (!rootDir) return "";
  const loadedRules: string[] = [];

  try {
    const candidates = ["AGENTS.md", "GEMINI.md"];
    for (const file of candidates) {
      const p = path.join(/* turbopackIgnore: true */ rootDir, file);
      try {
        const content = await fsPromises.readFile(/* turbopackIgnore: true */ p, "utf-8");
        if (content.trim()) {
          loadedRules.push(`### File: ${file}\n${content.trim()}`);
        }
      } catch {}
    }

    const rulesDir = path.join(rootDir, ".agents", "rules");
    try {
      const files = await fsPromises.readdir(rulesDir);
      for (const f of files) {
        if (f.endsWith(".md") || f.endsWith(".txt")) {
          const content = await fsPromises.readFile(path.join(rulesDir, f), "utf-8");
          if (content.trim()) {
            loadedRules.push(`### File: .agents/rules/${f}\n${content.trim()}`);
          }
        }
      }
    } catch {}
  } catch {}

  if (loadedRules.length === 0) return "";
  return `\n\n<user_rules>\n# Workspace Rules & Guidelines (Auto-driven from workspace root AGENTS.md / rules)\nThe following project-specific instructions MUST be followed during all code edits, plans, and responses:\n\n${loadedRules.join("\n\n")}\n</user_rules>`;
}

/** Bound mention-expanded context so a huge folder/git/terminal block can't flood the prompt. */
export function capMentionContext(text: string, max = 6000): string {
  return text.length > max ? `${text.slice(0, max)}\n…[truncated]` : text;
}

export async function buildMentionContext(
  userId: string,
  mentions: ParsedMention[],
  conversationId?: string,
): Promise<{ contextBlock: string; systemPromptOverride?: string; temperatureOverride?: number }> {
  if (!mentions.length) return { contextBlock: "" };
  const parts: string[] = [];
  let systemPromptOverride: string | undefined;
  let temperatureOverride: number | undefined;

  let ws = await getActiveWorkspace(userId);
  if (!ws) {
    try {
      ws = await ensureDefaultWorkspace(userId);
    } catch {
      /* no workspace available */
    }
  }
  const wsName = ws?.name ?? null;
  const rootDir = ws?.rootDir;

  for (const m of mentions) {
    if (m.type === "file") {
      if (!wsName) {
        parts.push(`[Referenced file: ${m.id} — no workspace]`);
        continue;
      }
      try {
        const r = await readFileWs(userId, wsName, m.id, undefined, rootDir);
        const content = r.content;
        parts.push(
          `[Referenced file: ${m.id}]\n\`\`\`\n${content}\n\`\`\``,
        );
      } catch {
        parts.push(`[Referenced file: ${m.id} — not found]`);
      }
    } else if (m.type === "skill") {
      try {
        const cleanSkill = m.id.replace(/^["']|["']$/g, "").trim().toLowerCase();
        const { loadPluginTools } = await import("@/lib/plugins/plugin-runtime");
        const pluginTools = await loadPluginTools(userId);
        
        const dbSkill = await db.plugin.findFirst({
          where: {
            name: { contains: cleanSkill },
            enabled: true,
            OR: [{ userId }, { user: { role: "system" } }],
          },
        });

        const matchTools = pluginTools.filter(
          (t) =>
            t.pluginName?.toLowerCase().includes(cleanSkill) ||
            t.name?.toLowerCase().includes(cleanSkill)
        );

        if (matchTools.length > 0) {
          const toolsContext = matchTools.map((t: any) => 
            `- Tool: "${t.name}"\n  Description: "${t.description || ''}"\n  Args Schema: ${JSON.stringify(t.inputSchema)}`
          ).join("\n\n");
          parts.push(
            `[Skill/Plugin "${dbSkill?.name || m.id}" is ENABLED and active]:\n${dbSkill?.description ? `Description: ${dbSkill.description}\n` : ""}\nProvided tools:\n${toolsContext}`
          );
        } else {
          const loadedSkill = await loadSkillInstructions(userId, cleanSkill, rootDir).catch(() => null);
          if (loadedSkill) {
            parts.push(
              `[Skill "${loadedSkill.name}" Instructions]:\n${loadedSkill.instructions}`,
            );
          } else if (dbSkill) {
            parts.push(`[Skill "${dbSkill.name}" is ENABLED. Description: ${dbSkill.description || "Active skill"}]`);
          } else {
            parts.push(`[Skill: ${m.id} is available for agent use.]`);
          }
        }
      } catch (e: any) {
        parts.push(`[Skill: ${m.id} is available. Note loading plugin tools: ${e?.message || String(e)}]`);
      }
    } else if (m.type === "mcp") {
      try {
        const cleanMcp = m.id.replace(/^["']|["']$/g, "").trim().toLowerCase();
        const mcpServer = await db.mcpServer.findFirst({
          where: {
            name: { contains: cleanMcp },
            OR: [{ userId }, { user: { role: "system" } }],
          },
        });
        if (mcpServer && mcpServer.status === "connected" && mcpServer.tools) {
          const toolsList = JSON.parse(mcpServer.tools as string);
          const toolsContext = toolsList.map((t: any) => 
            `- Tool: "${t.name}"\n  Description: "${t.description || ''}"\n  Args Schema: ${JSON.stringify(t.inputSchema)}`
          ).join("\n\n");
          parts.push(
            `[MCP Server "${mcpServer.name}" is CONNECTED and provides tools. You can invoke them using "mcp_call" with server="${mcpServer.name}", tool="<name>"]:\n\n${toolsContext}`
          );
        } else if (mcpServer) {
          parts.push(`[MCP server "${mcpServer.name}" is registered (status: ${mcpServer.status}). Connect it to enable tools.]`);
        } else {
          parts.push(`[MCP server "${m.id}" not found.]`);
        }
      } catch (e: any) {
        parts.push(`[MCP server ${m.id} tools lookup error: ${e?.message || String(e)}]`);
      }
    } else if (m.type === "agent") {
      try {
        const cleanName = m.id.replace(/^["']|["']$/g, "").trim().toLowerCase();
        const allPresets = await db.agentPreset.findMany({
          where: {
            OR: [{ isBuiltin: true }, { userId }],
          },
        });
        const preset = allPresets.find(
          (p) =>
            p.name.toLowerCase() === cleanName ||
            p.name.toLowerCase().replace(/[^a-z0-9]/g, "") === cleanName.replace(/[^a-z0-9]/g, "") ||
            p.name.toLowerCase().includes(cleanName) ||
            cleanName.includes(p.name.toLowerCase()),
        );
        if (preset) {
          // The preset's prompt goes into the SYSTEM prompt (as the user's
          // instructions) — repeating it here would pay for it twice.
          systemPromptOverride = preset.systemPrompt;
          if (typeof preset.temperature === "number") {
            temperatureOverride = preset.temperature;
          }
          parts.push(`[Agent preset activated: "${preset.name}" (${preset.description})]`);
        } else {
          parts.push(`[Agent preset: "${m.id}" — not found. Available presets: ${allPresets.map((p) => p.name).join(", ")}]`);
        }
      } catch {
        parts.push(`[Agent preset: "${m.id}" - error]`);
      }
    } else if (m.type === "folder") {
      if (!wsName) {
        parts.push(`[Referenced folder: ${m.id} — no workspace]`);
        continue;
      }
      const abs = safePath(userId, wsName, m.id || ".", rootDir);
      if (!abs) {
        parts.push(`[Referenced folder: ${m.id} — invalid path]`);
        continue;
      }
      try {
        const entries = await fsPromises.readdir(abs, { withFileTypes: true });
        const shown = entries.slice(0, 100);
        parts.push(
          `[Referenced folder: ${m.id || "."}]\n` +
            (shown.length
              ? shown.map((e) => `${e.isDirectory() ? "dir " : "file"} ${e.name}`).join("\n")
              : "(empty)") +
            (entries.length > shown.length ? `\n…[${entries.length - shown.length} more]` : ""),
        );
      } catch {
        parts.push(`[Referenced folder: ${m.id} — not found]`);
      }
    } else if (m.type === "rule") {
      const rules = await loadWorkspaceRules(rootDir).catch(() => "");
      parts.push(rules.trim() || "[Workspace rules: none found (AGENTS.md / .agents/rules).]");
    } else if (m.type === "git") {
      if (!rootDir) {
        parts.push("[Git context: no workspace]");
        continue;
      }
      try {
        const st = await gitStatus(rootDir);
        const files = (label: string, list: Array<{ path: string }>) =>
          list.length
            ? `${label}: ${list.slice(0, 20).map((f) => f.path).join(", ")}${
                list.length > 20 ? ` … +${list.length - 20}` : ""
              }`
            : "";
        const lines = [
          `[Git context] branch: ${st.branch || "(detached)"}${
            st.ahead ? ` ahead ${st.ahead}` : ""
          }${st.behind ? ` behind ${st.behind}` : ""}`,
          files("Staged", st.staged),
          files("Modified", st.modified),
          files("Untracked", st.untracked),
        ].filter(Boolean);
        parts.push(capMentionContext(lines.join("\n")));
      } catch {
        parts.push("[Git context unavailable.]");
      }
    } else if (m.type === "terminal") {
      const running = conversationId ? getRunningCommand(userId, conversationId) : null;
      if (!running) {
        parts.push("[Terminal: no command is currently running.]");
      } else {
        parts.push(
          capMentionContext(
            `[Running command: ${running.command} (${Math.round(running.elapsed / 1000)}s)]\n--- STDOUT ---\n${running.stdout}${
              running.stderr.trim() ? `\n--- STDERR ---\n${running.stderr}` : ""
            }`,
          ),
        );
      }
    }
  }

  return { contextBlock: parts.join("\n\n"), systemPromptOverride, temperatureOverride };
}
