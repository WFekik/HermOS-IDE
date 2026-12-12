import { db } from "@/lib/db";
import { scanWorkspaceSkills } from "@/lib/skills/loader";

export interface DiscoveryOptions {
  allowedMcpServerIds?: string[];
  workspaceDir?: string | null;
}

interface DiscoveredTool {
  name: string;
  description?: string;
  handler?: string;
  inputSchema?: unknown;
}

function sanitizeText(raw: unknown, maxLen = 240): string {
  const cleaned = String(raw ?? "")
    .replace(/[`\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

function summarizeInputSchema(schema: unknown): string {
  if (!schema || typeof schema !== "object") return "";
  const obj = schema as {
    properties?: Record<string, { type?: string; enum?: unknown[] }>;
    required?: unknown[];
  };
  if (!obj.properties || typeof obj.properties !== "object") return "";
  const required = new Set(Array.isArray(obj.required) ? obj.required.map(String) : []);
  const entries = Object.entries(obj.properties).slice(0, 8);
  if (entries.length === 0) return "";
  const params = entries.map(([key, def]) => {
    const typeLabel = Array.isArray(def?.enum)
      ? def.enum.slice(0, 4).map(String).join("|")
      : typeof def?.type === "string"
        ? def.type
        : "any";
    const reqMark = required.has(key) ? "*" : "?";
    return `${sanitizeText(key, 48)}${reqMark}: ${sanitizeText(typeLabel, 48)}`;
  });
  const suffix = Object.keys(obj.properties).length > 8 ? ", ..." : "";
  return ` (${params.join(", ")}${suffix})`;
}

function parseToolsArray(raw: unknown): DiscoveredTool[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (t): t is DiscoveredTool =>
      t !== null && typeof t === "object" && typeof (t as { name?: unknown }).name === "string",
  );
}

export async function buildDiscoveryBlock(
  userId: string,
  opts?: DiscoveryOptions,
): Promise<string> {
  const parts: string[] = [];

  try {
    const systemUser = await db.user.findUnique({ where: { email: "system@hermos.local" } });
    const systemId = systemUser?.id;
    const ownerFilter = {
      OR: [{ userId }, ...(systemId ? [{ userId: systemId }] : [])],
    };

    const [mcpRows, allPlugins, diskSkills] = await Promise.all([
      db.mcpServer.findMany({
        where: ownerFilter,
        orderBy: { createdAt: "asc" },
      }),
      db.plugin.findMany({
        where: {
          ...ownerFilter,
          NOT: { name: { startsWith: "__" } },
        },
        orderBy: { createdAt: "asc" },
      }),
      Promise.resolve().then(() => scanWorkspaceSkills(opts?.workspaceDir)),
    ]);

    const dedupedMcp = new Map<string, (typeof mcpRows)[number]>();
    for (const row of mcpRows) {
      const existing = dedupedMcp.get(row.name);
      if (!existing || row.userId === userId) {
        dedupedMcp.set(row.name, row);
      }
    }

    const allowedSet = opts?.allowedMcpServerIds ? new Set(opts.allowedMcpServerIds) : null;
    const allowedMcp = Array.from(dedupedMcp.values()).filter(
      (s) => !allowedSet || allowedSet.has(s.id),
    );
    const mcpServers = allowedMcp.filter((s) => s.status === "connected");
    const unavailableMcp = allowedMcp.filter((s) => s.status !== "connected");

    if (mcpServers.length > 0) {
      parts.push(
        "## Connected MCP Servers\n" +
          "Invoke these tools via `mcp_call({ server, tool, args })`. Use them proactively when a task involves the service they expose, and never claim a service is unavailable without checking this list.\n",
      );
      for (const server of mcpServers) {
        if (!server.tools) {
          parts.push(
            `### MCP Server: "${sanitizeText(server.name, 80)}"\n(tool metadata not available yet; still callable via mcp_call)\n`,
          );
          continue;
        }
        try {
          if (typeof server.tools !== "string") continue;
          const tools = parseToolsArray(JSON.parse(server.tools));
          if (tools.length > 0) {
            parts.push(`### MCP Server: "${sanitizeText(server.name, 80)}"`);
            for (const t of tools) {
              const safeName = sanitizeText(t.name, 80);
              const safeDesc = sanitizeText(t.description) || "(no description)";
              const sig = summarizeInputSchema(t.inputSchema);
              parts.push(`- \`${safeName}\`${sig}: ${safeDesc}`);
            }
            parts.push("");
          }
        } catch (err) {
          console.error(`[discovery] Failed to parse tools for MCP server ${server.name}:`, err);
        }
      }
    }

    if (unavailableMcp.length > 0) {
      parts.push(
        "## Registered MCP Servers (not connected)\n" +
          "These exist but expose no tools until connected; mention them to the user instead of pretending the integration is missing.\n" +
          unavailableMcp
            .map((s) => `- \`${sanitizeText(s.name, 80)}\` (${sanitizeText(s.status, 32)})`)
            .join("\n") +
          "\n",
      );
    }

    const dedupedPlugins = new Map<string, (typeof allPlugins)[number]>();
    for (const row of allPlugins) {
      const existing = dedupedPlugins.get(row.name);
      if (!existing || row.userId === userId) {
        dedupedPlugins.set(row.name, row);
      }
    }

    const activeEntries = Array.from(dedupedPlugins.values()).filter((p) => p.enabled);
    const dbSkills = activeEntries.filter((p) => p.type === "skill");

    const skillLines: string[] = [];
    const seenSkillNames = new Set<string>();

    for (const s of dbSkills) {
      const name = sanitizeText(s.name, 80);
      if (!name || seenSkillNames.has(name.toLowerCase())) continue;
      seenSkillNames.add(name.toLowerCase());
      const desc = sanitizeText(s.description, 200) || "Skill instructions available.";
      skillLines.push(`- \`${name}\`: ${desc}`);
    }

    for (const s of diskSkills) {
      const name = sanitizeText(s.name, 80);
      if (!name || seenSkillNames.has(name.toLowerCase())) continue;
      seenSkillNames.add(name.toLowerCase());
      const desc = sanitizeText(s.description, 200) || "Workspace skill instructions available.";
      skillLines.push(`- \`${name}\` (${sanitizeText(s.source, 32)}): ${desc}`);
    }

    if (skillLines.length > 0) {
      parts.push(
        "## Active Skills\n" +
          "Skills use progressive disclosure. When a task matches a skill's description, call `load_skill({ name })` BEFORE acting instead of guessing at its contents:\n" +
          skillLines.join("\n") +
          "\n",
      );
    }

    const runnableEntries: Array<{
      name: string;
      type: string;
      description: string;
      tools: DiscoveredTool[];
    }> = [];

    for (const p of activeEntries) {
      if (!p.manifest) {
        if (p.type !== "skill") {
          runnableEntries.push({
            name: p.name,
            type: p.type,
            description: p.description || "No description provided.",
            tools: [],
          });
        }
        continue;
      }
      try {
        if (typeof p.manifest !== "string") continue;
        const parsedManifest = JSON.parse(p.manifest) as { tools?: unknown };
        const manifestTools = parseToolsArray(parsedManifest?.tools).filter(
          (t) => t.handler !== "instructions",
        );
        if (manifestTools.length > 0) {
          runnableEntries.push({
            name: p.name,
            type: p.type,
            description: p.description || "",
            tools: manifestTools,
          });
        }
      } catch (err) {
        console.error(`[discovery] Failed to parse manifest for plugin ${p.name}:`, err);
      }
    }

    if (runnableEntries.length > 0) {
      parts.push(
        "## Active Plugins\n" +
          "Invoke these tools via `plugin_call({ plugin, tool, args })`; prefer them over ad-hoc shell work when they expose the capability.\n",
      );
      for (const p of runnableEntries) {
        parts.push(
          `### Plugin: "${sanitizeText(p.name, 80)}" (${sanitizeText(p.type, 24)})\nDescription: ${sanitizeText(p.description, 240)}`,
        );
        if (p.tools.length > 0) {
          parts.push("Exposed Tools:");
          for (const t of p.tools) {
            const safeName = sanitizeText(t.name, 80);
            const safeDesc = sanitizeText(t.description) || "(no description)";
            const sig = summarizeInputSchema(t.inputSchema);
            parts.push(`- \`${safeName}\`${sig}: ${safeDesc}`);
          }
        }
        parts.push("");
      }
    }
  } catch (err) {
    console.error("[discovery] Error building discovery block:", err);
  }

  parts.push(
    "## Dynamic Integration\n" +
      "- Install MCP servers: `install_mcp_server({ name, transport, command, args, url })`\n" +
      "- Create skills/plugins: `create_skill({ name, description, type, manifest })`\n",
  );

  return "\n\n# Integrations Discovery\n" + parts.join("\n") + "\n";
}
