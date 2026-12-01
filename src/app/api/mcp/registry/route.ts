import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { withErrorHandler, ok } from "@/app/api/_lib/helpers";
import { fetchWithSsrf } from "@/lib/ai/ssrf-fetch";
import {
  CURATED_MCP_FALLBACK,
  type McpRegistryEnvVar,
  type McpRegistryServerEntry,
} from "@/lib/mcp/catalog";

export const dynamic = "force-dynamic";

const REGISTRY_BASE_URL = "https://registry.modelcontextprotocol.io/v0.1/servers";
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 100;
const FETCH_TIMEOUT_MS = 5000;

interface RegistryCacheEntry {
  servers: McpRegistryServerEntry[];
  nextCursor: string | null;
  cachedAt: number;
}

const g = globalThis as unknown as {
  __hermosMcpRegistryCache?: Map<string, RegistryCacheEntry>;
};
const registryCache = (g.__hermosMcpRegistryCache ??= new Map());

function sanitizeShortName(raw: string): string {
  const tail = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  return tail
    .replace(/^server-/, "")
    .replace(/[^a-zA-Z0-9_-]/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || "mcp-server";
}

function parseRegistryEntry(rawItem: unknown): McpRegistryServerEntry | null {
  if (!rawItem || typeof rawItem !== "object") return null;
  const wrapper = rawItem as Record<string, unknown>;
  const serverObj =
    wrapper.server && typeof wrapper.server === "object"
      ? (wrapper.server as Record<string, unknown>)
      : wrapper;

  const fullName = typeof serverObj.name === "string" ? serverObj.name.trim() : "";
  if (!fullName) return null;

  const description =
    typeof serverObj.description === "string" ? serverObj.description.trim() : "";
  const version =
    typeof serverObj.version === "string" && serverObj.version.trim()
      ? serverObj.version.trim()
      : "latest";
  const repoObj =
    serverObj.repository && typeof serverObj.repository === "object"
      ? (serverObj.repository as Record<string, unknown>)
      : null;
  const repositoryUrl =
    repoObj && typeof repoObj.url === "string" ? repoObj.url : undefined;
  const websiteUrl =
    typeof serverObj.websiteUrl === "string" ? serverObj.websiteUrl : undefined;

  const packages = Array.isArray(serverObj.packages)
    ? (serverObj.packages as Array<Record<string, unknown>>)
    : [];
  const remotes = Array.isArray(serverObj.remotes)
    ? (serverObj.remotes as Array<Record<string, unknown>>)
    : [];

  const envVars: McpRegistryEnvVar[] = [];
  let transport: "stdio" | "sse" | "streamable-http" = "stdio";
  let command: string | undefined;
  let args: string[] | undefined;
  let url: string | undefined;
  let headers: Record<string, string> | undefined;
  let packageName: string | undefined;
  let registryType: string | undefined;

  const npmPkg =
    packages.find((p) => p.registryType === "npm" || p.registry_name === "npm") ??
    packages[0];

  if (npmPkg) {
    const pkgId =
      typeof npmPkg.identifier === "string"
        ? npmPkg.identifier
        : typeof npmPkg.name === "string"
          ? npmPkg.name
          : undefined;
    const regType =
      typeof npmPkg.registryType === "string"
        ? npmPkg.registryType
        : typeof npmPkg.registry_name === "string"
          ? npmPkg.registry_name
          : "npm";
    packageName = pkgId;
    registryType = regType;

    const rawEnv = Array.isArray(npmPkg.environmentVariables)
      ? (npmPkg.environmentVariables as Array<Record<string, unknown>>)
      : Array.isArray(npmPkg.environment_variables)
        ? (npmPkg.environment_variables as Array<Record<string, unknown>>)
        : [];
    for (const ev of rawEnv) {
      if (typeof ev.name === "string" && ev.name.trim()) {
        envVars.push({
          name: ev.name.trim(),
          description: typeof ev.description === "string" ? ev.description : undefined,
          isRequired: Boolean(ev.isRequired ?? ev.is_required),
          isSecret: Boolean(ev.isSecret ?? ev.is_secret),
          default: typeof ev.default === "string" ? ev.default : undefined,
        });
      }
    }

    if (pkgId && (regType === "npm" || regType === "npx")) {
      transport = "stdio";
      command = "npx";
      args = ["-y", pkgId];
    } else if (pkgId && (regType === "pypi" || regType === "uvx")) {
      transport = "stdio";
      command = "uvx";
      args = [pkgId];
    } else if (pkgId && regType === "oci") {
      transport = "stdio";
      command = "docker";
      args = ["run", "-i", "--rm", pkgId];
    }
  }

  if (!command && remotes.length > 0) {
    const remote = remotes[0];
    const rType = typeof remote.type === "string" ? remote.type.toLowerCase() : "";
    const rUrl = typeof remote.url === "string" ? remote.url : undefined;
    if (rUrl) {
      url = rUrl;
      transport = rType === "sse" ? "sse" : "streamable-http";
      const rawHeaders = Array.isArray(remote.headers)
        ? (remote.headers as Array<Record<string, unknown>>)
        : [];
      if (rawHeaders.length > 0) {
        headers = {};
        for (const h of rawHeaders) {
          if (typeof h.name === "string" && h.name.trim()) {
            const hName = h.name.trim();
            const hDefault = typeof h.default === "string" ? h.default : "";
            headers[hName] = hDefault;
            envVars.push({
              name: hName,
              description: typeof h.description === "string" ? h.description : `Header: ${hName}`,
              isRequired: Boolean(h.isRequired ?? h.is_required),
              isSecret: Boolean(h.isSecret ?? h.is_secret ?? true),
              default: hDefault || undefined,
            });
          }
        }
      }
    }
  }

  if (!command && !url) return null;

  const titleFromMeta =
    typeof serverObj.title === "string" && serverObj.title.trim()
      ? serverObj.title.trim()
      : fullName;

  return {
    id: fullName,
    name: sanitizeShortName(fullName),
    title: titleFromMeta,
    description,
    version,
    transport,
    command,
    args,
    url,
    headers,
    envVars,
    repositoryUrl,
    websiteUrl,
    packageName,
    registryType,
    official: fullName.startsWith("io.github.modelcontextprotocol/"),
  };
}

function filterFallback(query: string, transportFilter: string): McpRegistryServerEntry[] {
  const q = query.trim().toLowerCase();
  return CURATED_MCP_FALLBACK.filter((entry) => {
    if (transportFilter && entry.transport !== transportFilter) return false;
    if (!q) return true;
    return (
      entry.name.toLowerCase().includes(q) ||
      entry.title.toLowerCase().includes(q) ||
      entry.description.toLowerCase().includes(q) ||
      (entry.packageName?.toLowerCase().includes(q) ?? false)
    );
  });
}

export const GET = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();
  const limited = await withRateLimit(req, `mcp-registry:${user.id}`, {
    capacity: 30,
    refillPerSec: 0.5,
  });
  if (limited) return limited;

  const { searchParams } = new URL(req.url);
  const query = (searchParams.get("q") ?? "").trim().slice(0, 120);
  const cursor = (searchParams.get("cursor") ?? "").trim().slice(0, 200);
  const transportFilter = (searchParams.get("transport") ?? "").trim();
  const forceRefresh = searchParams.get("refresh") === "1";
  const rawLimit = Number(searchParams.get("limit") ?? "24");
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 50) : 24;

  const cacheKey = `${query}|${cursor}|${limit}|${transportFilter}`;
  const cached = registryCache.get(cacheKey);
  if (!forceRefresh && cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
    registryCache.delete(cacheKey);
    registryCache.set(cacheKey, cached);
    return ok({
      servers: cached.servers,
      nextCursor: cached.nextCursor,
      source: "cache" as const,
      cachedAt: cached.cachedAt,
    });
  }

  try {
    const upstreamUrl = new URL(REGISTRY_BASE_URL);
    upstreamUrl.searchParams.set("limit", String(limit));
    if (query) upstreamUrl.searchParams.set("search", query);
    if (cursor) upstreamUrl.searchParams.set("cursor", cursor);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetchWithSsrf(upstreamUrl.toString(), {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": "HermOS-IDE/1.0",
        },
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new Error(`Registry HTTP ${res.status}`);
      }

      const data = (await res.json()) as {
        servers?: unknown[];
        metadata?: { nextCursor?: string | null };
        nextCursor?: string | null;
      };

      const parsed: McpRegistryServerEntry[] = [];
      const seenIds = new Set<string>();
      for (const item of Array.isArray(data.servers) ? data.servers : []) {
        const entry = parseRegistryEntry(item);
        if (!entry) continue;
        if (transportFilter && entry.transport !== transportFilter) continue;
        if (seenIds.has(entry.id)) continue;
        seenIds.add(entry.id);
        parsed.push(entry);
      }

      const nextCursor = data.metadata?.nextCursor ?? data.nextCursor ?? null;
      const now = Date.now();
      registryCache.delete(cacheKey);
      for (const [k, v] of registryCache.entries()) {
        if (now - v.cachedAt >= CACHE_TTL_MS) {
          registryCache.delete(k);
        }
      }
      while (registryCache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = registryCache.keys().next().value;
        if (oldestKey === undefined) break;
        registryCache.delete(oldestKey);
      }
      registryCache.set(cacheKey, {
        servers: parsed,
        nextCursor,
        cachedAt: now,
      });

      return ok({
        servers: parsed,
        nextCursor,
        source: "registry" as const,
        cachedAt: now,
      });
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    const fallback = filterFallback(query, transportFilter);
    return ok({
      servers: fallback,
      nextCursor: null,
      source: "fallback" as const,
      warning:
        err instanceof Error
          ? `Live registry unavailable (${err.message}); showing curated real MCP packages.`
          : "Live registry unavailable; showing curated real MCP packages.",
    });
  }
});
