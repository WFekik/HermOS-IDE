import fs from "node:fs";
import path from "node:path";
import { execFile } from "child_process";
import { promisify } from "util";
import { db } from "@/lib/db";
import { fetchWithSsrf } from "@/lib/ai/ssrf-fetch";
import { commandsDisabledMessage, getActiveWorkspace } from "@/lib/workspace";
import { tryDecryptJson } from "@/lib/encryption";
import type { PluginTool } from "@/lib/types";

const execFileAsync = promisify(execFile);

const SCRIPT_TIMEOUT_MS = 15_000;
const API_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

/**
 * Env keys that must never be set on a spawned child process from untrusted
 * config — they allow code injection at child startup (NODE_OPTIONS) or
 * binary/library hijacking (LD_PRELOAD, DYLD_*, PATH, COMSPEC…). Shared by
 * the plugin runtime and the MCP stdio manager so both spawn paths enforce
 * the same deny-list.
 */
export const BLOCKED_INJECT_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "IFS",
]);

export interface PluginHookSpec {
  event: string;
  handler: "api" | "script";
  endpoint?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
}

export interface PluginManifest {
  tools?: Array<
    PluginTool & {
      method?: string;
      headers?: Record<string, string>;
      instructions?: string;
      allowedTools?: string[];
    }
  >;
  hooks?: Array<string | PluginHookSpec>;
  settings?: unknown[];
  configSchema?: unknown[];
  instructions?: string;
  allowedTools?: string[];
  installDir?: string;
}

export interface ExecutePluginContext {
  userId?: string;
  cwd?: string;
  config?: Record<string, string>;
}

type ExtendedPluginTool = Omit<PluginTool, "handler"> & {
  handler?: "api" | "script" | "instructions";
  args?: string[];
  method?: string;
  headers?: Record<string, string>;
  instructions?: string;
  allowedTools?: string[];
};

function buildScrubbedPluginEnv(
  decryptedConfig?: Record<string, string>,
): Record<string, string> {
  const isWin = process.platform === "win32";
  const ALLOWED_ENV_KEYS = isWin
    ? [
        "PATH",
        "SystemRoot",
        "PATHEXT",
        "COMSPEC",
        "SystemDrive",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "HOME",
      ]
    : ["PATH", "HOME", "USER", "SHELL", "TMPDIR", "LANG", "LC_ALL"];

  const cleanEnv: Record<string, string> = {};
  for (const key of ALLOWED_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) cleanEnv[key] = val;
  }

  if (decryptedConfig) {
    for (const [k, v] of Object.entries(decryptedConfig)) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k)) continue;
      if (BLOCKED_INJECT_ENV_KEYS.has(k.toUpperCase())) continue;
      if (typeof v === "string") {
        cleanEnv[k] = v;
      }
    }
  }
  return cleanEnv;
}

async function resolvePluginExecutionData(pluginId?: string): Promise<{
  config?: Record<string, string>;
  instructions?: string;
  allowedTools?: string[];
  installDir?: string;
}> {
  if (!pluginId) return {};
  try {
    const row = await db.plugin.findUnique({ where: { id: pluginId } });
    if (!row) return {};
    const config = tryDecryptJson<Record<string, string>>(row.config);
    let manifest: PluginManifest = {};
    if (row.manifest) {
      try {
        manifest = JSON.parse(row.manifest) as PluginManifest;
      } catch {
        manifest = {};
      }
    }
    return {
      config,
      instructions: manifest.instructions,
      allowedTools: manifest.allowedTools,
      installDir: manifest.installDir,
    };
  } catch {
    return {};
  }
}

async function resolveActivePluginsForUser(userId: string) {
  const rows = await db.plugin.findMany({
    where: {
      OR: [{ userId }, { user: { role: "system" } }],
      NOT: { name: { startsWith: "__" } },
    },
    orderBy: { createdAt: "asc" },
  });

  // User-owned rows override system rows of the same name (including disabling them).
  const resolved = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const existing = resolved.get(row.name);
    if (!existing || row.userId === userId) {
      resolved.set(row.name, row);
    }
  }

  return Array.from(resolved.values()).filter((p) => p.enabled);
}

function assertExternalEndpointSafe(endpoint: string): URL {
  const parsed = new URL(endpoint);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported plugin endpoint protocol: ${parsed.protocol}`);
  }
  const appPort = process.env.PORT?.trim() || "3000";
  let host = parsed.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  if (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  const effectivePort =
    parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  const isLoopbackOrSelfHost =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host.startsWith("127.") ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1" ||
    host === "::ffff:127.0.0.1" ||
    host === "0.0.0.0" ||
    host === "::";
  if (isLoopbackOrSelfHost && (effectivePort === appPort || effectivePort === "3000")) {
    throw new Error("Plugin endpoint cannot target the host application port.");
  }
  return parsed;
}

function interpolateConfigPlaceholders(
  value: string,
  config: Record<string, string> | undefined,
): string {
  return value.replace(/\$\{([a-zA-Z0-9_]+)\}/g, (_, key: string) =>
    config?.[key] ?? "",
  );
}

function interpolateHeaders(
  headers: Record<string, string> | undefined,
  config: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [k, v] of Object.entries(headers)) {
    out[k] = interpolateConfigPlaceholders(v, config);
  }
  return out;
}

async function readResponseWithLimit(
  res: Response,
  maxBytes: number,
): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Plugin API response exceeded ${maxBytes} byte limit.`);
      }
      chunks.push(value);
    }
  }

  return Buffer.concat(chunks).toString("utf8");
}

export async function loadPluginTools(userId: string): Promise<PluginTool[]> {
  try {
    const activePlugins = await resolveActivePluginsForUser(userId);
    const pluginTools: PluginTool[] = [];

    for (const p of activePlugins) {
      if (!p.manifest) continue;
      try {
        const manifest: PluginManifest =
          typeof p.manifest === "string"
            ? JSON.parse(p.manifest)
            : (p.manifest as unknown as PluginManifest);

        if (manifest.tools && Array.isArray(manifest.tools) && manifest.tools.length > 0) {
          pluginTools.push(
            ...manifest.tools.map((t) => ({
              ...t,
              pluginId: p.id,
              pluginName: p.name,
            })),
          );
        } else if (p.type === "skill" && manifest.instructions) {
          const slug = p.name.replace(/[^a-zA-Z0-9_]/g, "_");
          pluginTools.push({
            name: `skill_${slug}`,
            description: p.description || `Apply ${p.name} skill instructions`,
            handler: "instructions",
            instructions: manifest.instructions,
            allowedTools: manifest.allowedTools,
            pluginId: p.id,
            pluginName: p.name,
            inputSchema: {
              type: "object",
              properties: {
                context: { type: "string" },
              },
            },
          } as unknown as PluginTool);
        }
      } catch (e) {
        console.error(`Failed to parse manifest for plugin ${p.name}:`, e);
      }
    }
    return pluginTools;
  } catch (e) {
    console.error("Failed loading plugin tools:", e);
    return [];
  }
}

/**
 * Executes a custom plugin tool or skill instruction handler cleanly with security isolation.
 */
export async function executePluginTool(
  rawTool: PluginTool,
  args: any = {},
  context?: ExecutePluginContext,
): Promise<any> {
  const tool = rawTool as ExtendedPluginTool;
  const pluginData = await resolvePluginExecutionData(tool.pluginId);
  const config = context?.config ?? pluginData.config;

  // Return SKILL.md / markdown instructions cleanly instead of throwing on missing handler.
  if (
    tool.handler === "instructions" ||
    (!tool.handler && (tool.instructions || pluginData.instructions))
  ) {
    const instructions = tool.instructions ?? pluginData.instructions ?? "";
    if (!instructions.trim()) {
      throw new Error(`Skill "${tool.pluginName || tool.name}" has no instructions.`);
    }
    return {
      ok: true,
      mode: "instructions",
      skill: tool.pluginName || tool.name,
      instructions,
      allowedTools: tool.allowedTools ?? pluginData.allowedTools ?? [],
      context: typeof args?.context === "string" ? args.context : undefined,
    };
  }

  if (tool.handler === "api") {
    if (!tool.endpoint) {
      throw new Error(`Plugin tool "${tool.name}" is configured as api but has no endpoint.`);
    }
    const endpoint = interpolateConfigPlaceholders(tool.endpoint, config).trim();
    if (!endpoint) {
      throw new Error(`Plugin tool "${tool.name}" has an empty or unconfigured endpoint.`);
    }
    assertExternalEndpointSafe(endpoint);

    const method = (tool.method || "POST").toUpperCase();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...interpolateHeaders(tool.headers, config),
    };
    if (config) {
      for (const [k, v] of Object.entries(config)) {
        if (/token|key|secret|auth/i.test(k) && v && !headers.Authorization) {
          headers[`X-Plugin-${k.replace(/[^a-zA-Z0-9_-]/g, "-")}`] = v;
        }
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
    try {
      const response = await fetchWithSsrf(endpoint, {
        method,
        headers,
        body: method === "GET" || method === "HEAD" ? undefined : JSON.stringify(args ?? {}),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`API plugin tool returned error status: ${response.status}`);
      }
      const text = await readResponseWithLimit(response, MAX_OUTPUT_BYTES);
      try {
        return JSON.parse(text);
      } catch {
        return { ok: true, output: text };
      }
    } finally {
      clearTimeout(timer);
    }
  }

  if (tool.handler === "script") {
    const disabled = commandsDisabledMessage();
    if (disabled) {
      return { error: `Plugin script execution disabled on this deployment: ${disabled}` };
    }
    if (!tool.command) {
      throw new Error(`Plugin tool "${tool.name}" is configured as script but has no command.`);
    }

    const baseArgs = Array.isArray(tool.args) ? tool.args.map(String) : [];
    const flagArgs = Object.entries(args || {}).map(([k, v]) => {
      const cleanKey = String(k).replace(/[^a-zA-Z0-9_-]/g, "");
      return `--${cleanKey}=${String(v ?? "")}`;
    });
    const combinedArgs = [...baseArgs, ...flagArgs];

    let cwd = context?.cwd;
    if (!cwd && context?.userId) {
      cwd = (await getActiveWorkspace(context.userId).catch(() => undefined))?.rootDir;
    }
    if (!cwd && pluginData.installDir && fs.existsSync(pluginData.installDir)) {
      cwd = pluginData.installDir;
    }
    if (cwd && !fs.existsSync(cwd)) {
      cwd = undefined;
    }

    let command = tool.command;
    if (command.startsWith("./") || command.startsWith(".\\")) {
      if (!pluginData.installDir) {
        throw new Error(`Relative plugin command "${command}" requires an installed plugin directory.`);
      }
      const installRoot = path.resolve(pluginData.installDir);
      // Normalize Windows separators so containment is enforced identically on POSIX.
      const candidate = path.resolve(installRoot, command.replace(/\\/g, "/"));
      const rel = path.relative(installRoot, candidate);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error(`Plugin script command escapes install directory: "${command}".`);
      }
      command = candidate;
    }

    const { stdout, stderr } = await execFileAsync(command, combinedArgs, {
      timeout: SCRIPT_TIMEOUT_MS,
      maxBuffer: MAX_OUTPUT_BYTES,
      cwd,
      env: buildScrubbedPluginEnv(config) as NodeJS.ProcessEnv,
    });

    if (stderr && stderr.trim().length > 0) {
      console.warn(`Plugin tool "${tool.name}" warning stream:`, stderr);
    }
    return { ok: true, output: stdout.trim() };
  }

  throw new Error(`Unsupported plugin handler mode: ${tool.handler}`);
}

export interface HookDispatchResult {
  pluginName: string;
  event: string;
  ok: boolean;
  error?: string;
}

/**
 * Runs matching enabled plugin hooks for a lifecycle event without interrupting the main flow.
 */
export async function runPluginHooks(
  userId: string,
  event: string,
  payload: Record<string, unknown>,
  context?: { cwd?: string },
): Promise<HookDispatchResult[]> {
  const activePlugins = await resolveActivePluginsForUser(userId);
  const results: HookDispatchResult[] = [];

  for (const p of activePlugins) {
    if (!p.manifest) continue;
    let manifest: PluginManifest;
    try {
      manifest = JSON.parse(p.manifest) as PluginManifest;
    } catch {
      continue;
    }
    if (!Array.isArray(manifest.hooks)) continue;

    for (const h of manifest.hooks) {
      if (typeof h === "string" || h.event !== event) continue;
      try {
        await executePluginTool(
          {
            name: `hook_${h.event}`,
            description: `Hook ${h.event}`,
            handler: h.handler,
            endpoint: h.endpoint,
            headers: h.headers,
            command: h.command,
            args: h.args,
            pluginId: p.id,
            pluginName: p.name,
            inputSchema: {},
          } as unknown as PluginTool,
          { event, ...payload },
          { userId, cwd: context?.cwd },
        );
        results.push({ pluginName: p.name, event, ok: true });
      } catch (err) {
        results.push({
          pluginName: p.name,
          event,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return results;
}
