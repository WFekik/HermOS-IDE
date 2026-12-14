import { db } from "@/lib/db";
import { scanWorkspaceSkills } from "@/lib/skills/loader";
import * as fs from "node:fs/promises";
import * as pathModule from "node:path";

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

const REPO_MAP_SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".next", ".next-build", "target",
  "coverage", ".checkpoints", ".hermos", "out", "vendor", "__pycache__",
  ".turbo", ".cache", ".venv", "venv", ".pytest_cache",
]);
const REPO_MAP_MAX_DIRS = 2000;
const REPO_MAP_MAX_DEPTH = 12;
const REPO_MAP_DEADLINE_MS = 1500;
const REPO_MAP_CACHE_TTL_MS = 60_000;
const repoMapCache = new Map<string, { at: number; promise: Promise<string> }>();
const REPO_MAP_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs",
  ".java", ".rb", ".php", ".cs", ".cpp", ".h", ".swift", ".kt",
]);
const REPO_MAP_MAX_FILES = 600;
const REPO_MAP_MAX_BYTES = 256 * 1024;
const REPO_MAP_READ_CAP = 64 * 1024;
const REPO_MAP_DEFAULT_CHARS = 5000;

export interface RepoMapEntry {
  path: string;
  symbols: string[];
  score: number;
}

function extractSymbols(content: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const push = (name: string | undefined) => {
    if (name && !seen.has(name) && found.length < 6) {
      seen.add(name);
      found.push(name);
    }
  };
  for (const m of content.matchAll(
    /export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g,
  )) {
    push(m[1]);
  }
  for (const m of content.matchAll(/^\s*(?:def|class)\s+([A-Za-z_]\w*)/gm)) {
    push(m[1]);
  }
  return found;
}

/**
 * Rank files by inbound relative-import references, basename mentions
 * across the tree, and exported symbol count — a cheap relevance map so
 * agents start at the files that matter instead of wandering the tree.
 */
export function rankRepoMapEntries(
  entries: Array<{ path: string; content: string }>,
): RepoMapEntry[] {
  const normalize = (p: string) => p.split("\\").join("/");
  const byPath = new Map(entries.map((e) => [normalize(e.path), e]));
  const inbound = new Map<string, number>();
  const tokenCounts = new Map<string, number>();

  for (const e of entries) {
    const rel = normalize(e.path);
    const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    for (const m of e.content.matchAll(/(?:from\s+|import\s+|require\(\s*|import\(\s*)["']([^"']+)["']/g)) {
      const spec = m[1];
      if (!spec.startsWith(".")) continue;
      const rawBase = dir ? `${dir}/${spec}` : spec;
      // Resolve ./ and ../ segments before matching cleaned entry paths.
      const base = pathModule.posix.normalize(rawBase.split("\\").join("/"));
      const candidates = [
        base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.jsx`,
        `${base}.py`, `${base}/index.ts`, `${base}/index.tsx`, `${base}/index.js`,
      ].map(normalize);
      const hit = candidates.find((c) => byPath.has(c));
      if (hit) inbound.set(hit, (inbound.get(hit) ?? 0) + 1);
    }
    for (const m of e.content.matchAll(/[A-Za-z0-9_$][\w$-]*/g)) {
      tokenCounts.set(m[0], (tokenCounts.get(m[0]) ?? 0) + 1);
    }
  }

  const ranked = entries.map((e) => {
    const rel = normalize(e.path);
    const base = rel.split("/").pop() ?? rel;
    const stem = base.replace(/\.[^.]+$/, "");
    const symbols = extractSymbols(e.content);
    const score =
      (inbound.get(rel) ?? 0) * 10 +
      Math.min(tokenCounts.get(stem) ?? 0, 50) +
      symbols.length * 2;
    return { path: rel, symbols, score };
  });
  ranked.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return ranked;
}

async function collectRepoMapEntries(workspaceDir: string): Promise<Array<{ path: string; content: string }>> {
  const out: Array<{ path: string; content: string }> = [];
  const deadline = Date.now() + REPO_MAP_DEADLINE_MS;
  let dirsVisited = 0;
  const walk = async (dir: string, relBase: string, depth: number): Promise<void> => {
    if (out.length >= REPO_MAP_MAX_FILES || dirsVisited >= REPO_MAP_MAX_DIRS || depth > REPO_MAP_MAX_DEPTH) return;
    if (Date.now() > deadline) return;
    dirsVisited++;
    let dirents: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
    try {
      dirents = (await fs.readdir(dir, { withFileTypes: true })) as never;
    } catch {
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (out.length >= REPO_MAP_MAX_FILES || Date.now() > deadline) return;
      const rel = relBase ? `${relBase}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (REPO_MAP_SKIP_DIRS.has(d.name.toLowerCase())) continue;
        await walk(pathModule.join(dir, d.name), rel, depth + 1);
      } else if (
        d.isFile() &&
        REPO_MAP_EXTENSIONS.has(pathModule.extname(d.name).toLowerCase())
      ) {
        const abs = pathModule.join(dir, d.name);
        try {
          const stat = await fs.stat(abs);
          if (stat.size > REPO_MAP_MAX_BYTES) continue;
          const content = (await fs.readFile(abs, "utf-8")).slice(0, REPO_MAP_READ_CAP);
          out.push({ path: rel, content });
        } catch {
          /* skip unreadable */
        }
      }
    }
  };
  await walk(workspaceDir, "", 0);
  return out;
}

/** Ranked, budget-capped repo map section for the discovery block (fail-open, memoized per workspace). */
export async function buildRepoMapSection(
  workspaceDir: string | null | undefined,
  maxChars: number = REPO_MAP_DEFAULT_CHARS,
): Promise<string> {
  if (!workspaceDir) return "";
  const cacheKey = `${workspaceDir}|${maxChars}`;
  const cached = repoMapCache.get(cacheKey);
  if (cached && Date.now() - cached.at < REPO_MAP_CACHE_TTL_MS) return cached.promise;
  const promise = (async (): Promise<string> => {
    try {
      const entries = await collectRepoMapEntries(workspaceDir);
      if (entries.length === 0) return "";
      const ranked = rankRepoMapEntries(entries);
      const lines: string[] = [
        "## Repository Map (ranked by relevance)",
        "Most-referenced files first. Start here; use grep/read for details instead of wandering the tree.",
      ];
      let used = lines.join("\n").length;
      for (const f of ranked) {
        const sym = f.symbols.length > 0 ? ` — ${f.symbols.join(", ")}` : "";
        const line = `- ${f.path.replace(/[\r\n]/g, "")}${sym}`;
        if (used + line.length + 1 > maxChars) break;
        lines.push(line);
        used += line.length + 1;
      }
      return lines.length > 2 ? `${lines.join("\n")}\n` : "";
    } catch {
      return "";
    }
  })();
  repoMapCache.set(cacheKey, { at: Date.now(), promise });
  return promise;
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

  const repoMap = await buildRepoMapSection(opts?.workspaceDir).catch(() => "");
  if (repoMap) parts.push(repoMap);

  parts.push(
    "## Dynamic Integration\n" +
      "- Install MCP servers: `install_mcp_server({ name, transport, command, args, url })`\n" +
      "- Create skills/plugins: `create_skill({ name, description, type, manifest })`\n",
  );

  return "\n\n# Integrations Discovery\n" + parts.join("\n") + "\n";
}
