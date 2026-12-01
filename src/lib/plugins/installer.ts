import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import AdmZip from "adm-zip";
import { z } from "zod";
import { APP_DATA_DIR, safeUserId } from "@/lib/paths";
import { fetchWithSsrf } from "@/lib/ai/ssrf-fetch";
import { encrypt } from "@/lib/encryption";
import { db } from "@/lib/db";
import { bumpIntegrationsVersion } from "@/lib/integrations-cache";

const MAX_PLUGIN_FILES = 200;
export const MAX_PLUGIN_TOTAL_BYTES = 10 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

export const pluginConfigFieldSchema = z.object({
  key: z.string().trim().min(1).max(80),
  label: z.string().trim().max(120).optional(),
  description: z.string().trim().max(400).optional(),
  secret: z.boolean().optional(),
  required: z.boolean().optional(),
  default: z.string().max(1000).optional(),
});

export const pluginToolSchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(1000).default(""),
  handler: z.enum(["api", "script", "instructions"]).default("api"),
  endpoint: z.string().trim().max(2000).optional(),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  command: z.string().trim().max(500).optional(),
  args: z.array(z.string().max(1000)).max(50).optional(),
  instructions: z.string().max(100_000).optional(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
});

export const pluginHookSchema = z.union([
  z.string().trim().min(1).max(80),
  z.object({
    event: z.string().trim().min(1).max(80),
    handler: z.enum(["api", "script"]).default("api"),
    endpoint: z.string().trim().max(2000).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    command: z.string().trim().max(500).optional(),
    args: z.array(z.string().max(1000)).max(30).optional(),
  }),
]);

export const hermosPluginManifestSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .refine((v) => !v.startsWith("__"), "Plugin name cannot start with __"),
  version: z.string().trim().min(1).max(40).default("1.0.0"),
  description: z.string().trim().max(1000).optional(),
  type: z.enum(["plugin", "skill"]).default("plugin"),
  author: z.string().trim().max(120).optional(),
  homepage: z.string().trim().max(2000).optional(),
  sourceUrl: z.string().trim().max(2000).optional(),
  checksumSha256: z
    .string()
    .trim()
    .regex(/^[a-fA-F0-9]{64}$/)
    .optional(),
  configSchema: z.array(pluginConfigFieldSchema).max(40).optional(),
  tools: z.array(pluginToolSchema).max(50).default([]),
  hooks: z.array(pluginHookSchema).max(30).optional(),
  instructions: z.string().max(100_000).optional(),
  allowedTools: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
});

export type HermosPluginManifest = z.infer<typeof hermosPluginManifestSchema>;

export interface PluginCapabilityReport {
  networkEndpoints: string[];
  scriptCommands: string[];
  secretConfigKeys: string[];
  hookEvents: string[];
  hasExecutableSurface: boolean;
}

export function getUserPluginsDir(userId: string): string {
  return path.join(APP_DATA_DIR, "plugins", safeUserId(userId));
}

export function normalizePluginSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (!cleaned || cleaned.startsWith("__")) return "custom-plugin";
  return cleaned;
}

export function inspectManifestCapabilities(
  manifest: HermosPluginManifest,
): PluginCapabilityReport {
  const networkEndpoints = new Set<string>();
  const scriptCommands = new Set<string>();
  const hookEvents = new Set<string>();

  for (const t of manifest.tools) {
    if (t.handler === "api" && t.endpoint) networkEndpoints.add(t.endpoint);
    if (t.handler === "script" && t.command) scriptCommands.add(t.command);
  }
  for (const h of manifest.hooks ?? []) {
    if (typeof h === "string") {
      hookEvents.add(h);
    } else {
      hookEvents.add(h.event);
      if (h.handler === "api" && h.endpoint) networkEndpoints.add(h.endpoint);
      if (h.handler === "script" && h.command) scriptCommands.add(h.command);
    }
  }
  const secretConfigKeys = (manifest.configSchema ?? [])
    .filter((f) => f.secret !== false && /key|secret|token|password|auth/i.test(f.key) || f.secret)
    .map((f) => f.key);

  return {
    networkEndpoints: Array.from(networkEndpoints),
    scriptCommands: Array.from(scriptCommands),
    secretConfigKeys,
    hookEvents: Array.from(hookEvents),
    hasExecutableSurface: networkEndpoints.size > 0 || scriptCommands.size > 0,
  };
}

function safeResolveUnder(baseDir: string, relPath: string): string {
  const cleanRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleanRel || cleanRel.includes("\0")) {
    throw new Error(`Invalid relative plugin path: ${relPath}`);
  }
  if (cleanRel.split("/").some((seg) => seg === ".." || seg === ".")) {
    throw new Error(`Path traversal rejected in plugin bundle: ${relPath}`);
  }
  const resolved = path.resolve(baseDir, cleanRel);
  const resolvedBase = path.resolve(baseDir);
  if (resolved !== resolvedBase && !resolved.startsWith(resolvedBase + path.sep)) {
    throw new Error(`Resolved plugin file escapes target directory: ${relPath}`);
  }
  return resolved;
}

export function verifySha256(buf: Buffer, expectedHex: string): void {
  const actual = crypto.createHash("sha256").update(buf).digest("hex");
  if (actual.toLowerCase() !== expectedHex.toLowerCase()) {
    throw new Error(
      `Plugin bundle SHA-256 mismatch (expected ${expectedHex.slice(0, 12)}..., got ${actual.slice(0, 12)}...).`,
    );
  }
}

export async function installPluginFromManifest(
  userId: string,
  rawManifest: unknown,
  options: {
    source?: string;
    sourceUrl?: string;
    config?: Record<string, string>;
    installDir?: string;
    enabled?: boolean;
  } = {},
) {
  const parsed = hermosPluginManifestSchema.parse(rawManifest);
  const slug = parsed.name;
  const capabilities = inspectManifestCapabilities(parsed);

  const storedManifest = {
    ...parsed,
    sourceUrl: options.sourceUrl ?? parsed.sourceUrl,
    installDir: options.installDir,
    capabilities,
  };

  const encryptedConfig =
    options.config && Object.keys(options.config).length > 0
      ? encrypt(JSON.stringify(options.config))
      : undefined;

  const row = await db.plugin.upsert({
    where: { userId_name: { userId, name: slug } },
    update: {
      description: parsed.description ?? null,
      type: parsed.type,
      version: parsed.version,
      source: options.source ?? options.sourceUrl ?? "custom",
      enabled: options.enabled ?? true,
      manifest: JSON.stringify(storedManifest),
      ...(encryptedConfig !== undefined ? { config: encryptedConfig } : {}),
    },
    create: {
      userId,
      name: slug,
      description: parsed.description ?? null,
      type: parsed.type,
      version: parsed.version,
      source: options.source ?? options.sourceUrl ?? "custom",
      enabled: options.enabled ?? true,
      manifest: JSON.stringify(storedManifest),
      ...(encryptedConfig !== undefined ? { config: encryptedConfig } : {}),
    },
  });

  bumpIntegrationsVersion(userId);
  return { row, manifest: storedManifest, capabilities };
}

export async function installPluginFromZip(
  userId: string,
  zipBuffer: Buffer,
  options: {
    expectedSha256?: string;
    source?: string;
    sourceUrl?: string;
    config?: Record<string, string>;
  } = {},
) {
  if (options.expectedSha256) {
    verifySha256(zipBuffer, options.expectedSha256);
  }

  const zip = new AdmZip(zipBuffer);
  const entries = zip.getEntries();
  if (entries.length === 0 || entries.length > MAX_PLUGIN_FILES) {
    throw new Error(`Plugin archive must contain 1-${MAX_PLUGIN_FILES} entries.`);
  }

  const extracted: Array<{ path: string; content: Buffer }> = [];
  let totalBytes = 0;

  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const entryName = entry.entryName.replace(/\\/g, "/");
    if (
      !entryName ||
      path.isAbsolute(entryName) ||
      entryName.includes("\0") ||
      entryName.split("/").some((seg) => seg === ".." || seg === ".")
    ) {
      throw new Error(`Unsafe ZIP entry path rejected: ${entry.entryName}`);
    }
    const unixMode = (entry.header.attr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new Error(`Symlink ZIP entry rejected: ${entry.entryName}`);
    }
    if (entry.header.size > MAX_SINGLE_FILE_BYTES) {
      throw new Error(`ZIP entry ${entry.entryName} exceeds 2MB limit.`);
    }
    if (totalBytes + entry.header.size > MAX_PLUGIN_TOTAL_BYTES) {
      throw new Error("Plugin archive exceeds 10MB limit.");
    }
    const data = entry.getData();
    if (data.length > MAX_SINGLE_FILE_BYTES) {
      throw new Error(`ZIP entry ${entry.entryName} exceeds 2MB limit.`);
    }
    totalBytes += data.length;
    if (totalBytes > MAX_PLUGIN_TOTAL_BYTES) {
      throw new Error("Plugin archive exceeds 10MB limit.");
    }
    extracted.push({ path: entryName, content: data });
  }

  const manifestEntry = extracted.find((e) =>
    /(^|\/)(hermos-plugin|plugin)\.json$/i.test(e.path),
  );
  if (!manifestEntry) {
    throw new Error("Plugin archive is missing hermos-plugin.json (or plugin.json).");
  }

  const prefix = manifestEntry.path.includes("/")
    ? manifestEntry.path.slice(0, manifestEntry.path.lastIndexOf("/") + 1)
    : "";
  const stripped = extracted
    .filter((e) => !prefix || e.path.startsWith(prefix))
    .map((e) => ({ path: prefix ? e.path.slice(prefix.length) : e.path, content: e.content }))
    .filter((e) => e.path.length > 0);

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(manifestEntry.content.toString("utf8"));
  } catch {
    throw new Error("Invalid JSON in plugin manifest.");
  }

  const parsed = hermosPluginManifestSchema.parse(rawJson);
  if (parsed.checksumSha256 && !options.expectedSha256) {
    verifySha256(zipBuffer, parsed.checksumSha256);
  }

  const targetDir = safeResolveUnder(getUserPluginsDir(userId), normalizePluginSlug(parsed.name));
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });
  for (const item of stripped) {
    const abs = safeResolveUnder(targetDir, item.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, item.content);
  }

  return installPluginFromManifest(userId, parsed, {
    source: options.source ?? "archive",
    sourceUrl: options.sourceUrl,
    config: options.config,
    installDir: targetDir,
  });
}

function resolveCandidateManifestUrls(urlOrNpm: string): string[] {
  const trimmed = urlOrNpm.trim();
  if (trimmed.startsWith("npm:")) {
    const pkg = trimmed.slice(4).trim();
    return [`https://registry.npmjs.org/${encodeURIComponent(pkg).replace(/%40/g, "@")}/latest`];
  }

  const parsed = new URL(trimmed);
  if (parsed.hostname === "github.com") {
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts.length >= 5 && parts[2] === "blob") {
      const [owner, repo, , branch, ...rest] = parts;
      return [`https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${rest.join("/")}`];
    }
    if (parts.length >= 4 && parts[2] === "tree") {
      const [owner, repo, , branch, ...rest] = parts;
      const subpath = rest.join("/");
      const prefix = subpath ? `${subpath}/` : "";
      return [
        `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${prefix}hermos-plugin.json`,
        `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${prefix}plugin.json`,
      ];
    }
    if (parts.length >= 2) {
      const [owner, repo] = parts;
      const cleanRepo = repo.replace(/\.git$/, "");
      return [
        `https://raw.githubusercontent.com/${owner}/${cleanRepo}/main/hermos-plugin.json`,
        `https://raw.githubusercontent.com/${owner}/${cleanRepo}/master/hermos-plugin.json`,
        `https://raw.githubusercontent.com/${owner}/${cleanRepo}/main/plugin.json`,
      ];
    }
  }
  return [trimmed];
}

async function readResponseBufferWithLimit(
  res: Response,
  maxBytes: number,
): Promise<Buffer> {
  const contentLengthHeader = res.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error("Remote plugin payload exceeds 10MB limit.");
    }
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error("Remote plugin payload exceeds 10MB limit.");
    }
    return buf;
  }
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
        throw new Error("Remote plugin payload exceeds 10MB limit.");
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks, total);
}

export async function installPluginFromUrl(
  userId: string,
  urlOrNpm: string,
  options: { expectedSha256?: string; config?: Record<string, string> } = {},
) {
  const candidates = resolveCandidateManifestUrls(urlOrNpm);
  let lastError = "Unable to install plugin from source.";

  for (const candidate of candidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetchWithSsrf(candidate, {
        method: "GET",
        headers: {
          Accept: "application/json, application/zip, */*",
          "User-Agent": "HermOS-IDE/1.0",
        },
        signal: controller.signal,
      });

      if (!res.ok) {
        lastError = `HTTP ${res.status} fetching ${candidate}`;
        continue;
      }

      const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
      const buf = await readResponseBufferWithLimit(res, MAX_PLUGIN_TOTAL_BYTES);

      if (contentType.includes("zip") || candidate.toLowerCase().endsWith(".zip")) {
        return installPluginFromZip(userId, buf, {
          expectedSha256: options.expectedSha256,
          source: "zip-url",
          sourceUrl: urlOrNpm,
          config: options.config,
        });
      }

      if (options.expectedSha256) {
        verifySha256(buf, options.expectedSha256);
      }

      const json = JSON.parse(buf.toString("utf8")) as Record<string, unknown>;
      // Support npm package metadata containing a `hermosPlugin` / `hermos` manifest block.
      const manifestCandidate =
        json.hermosPlugin && typeof json.hermosPlugin === "object"
          ? json.hermosPlugin
          : json.hermos && typeof json.hermos === "object"
            ? json.hermos
            : json;

      return installPluginFromManifest(userId, manifestCandidate, {
        source: urlOrNpm.startsWith("npm:") ? "npm" : urlOrNpm.includes("github") ? "github" : "url",
        sourceUrl: urlOrNpm,
        config: options.config,
      });
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error(lastError);
}

export function deletePluginStorage(userId: string, slugOrName: string): void {
  try {
    const dir = safeResolveUnder(getUserPluginsDir(userId), normalizePluginSlug(slugOrName));
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // Best-effort cleanup.
  }
}
