import type { HermosPluginManifest } from "@/lib/plugins/installer";
import { fetchWithSsrf } from "@/lib/ai/ssrf-fetch";

export interface PluginCatalogEntry {
  id: string;
  title: string;
  category: string;
  author: string;
  tags: string[];
  manifest: HermosPluginManifest;
}

export const CURATED_PLUGINS_CATALOG: PluginCatalogEntry[] = [
  {
    id: "hermos-slack-webhook",
    title: "Slack Incoming Webhook",
    category: "Team Messaging",
    author: "HermOS Community",
    tags: ["slack", "notifications", "webhook"],
    manifest: {
      name: "slack-webhook",
      version: "1.1.0",
      description: "Send formatted updates and build alerts to a Slack Incoming Webhook URL.",
      type: "plugin",
      homepage: "https://api.slack.com/messaging/webhooks",
      configSchema: [
        {
          key: "SLACK_WEBHOOK_URL",
          label: "Slack Webhook URL",
          description: "https://hooks.slack.com/services/...",
          secret: true,
          required: true,
        },
      ],
      tools: [
        {
          name: "slack_send_message",
          description: "Post a notification message to the configured Slack webhook.",
          handler: "api",
          endpoint: "${SLACK_WEBHOOK_URL}",
          method: "POST",
          inputSchema: {
            type: "object",
            properties: {
              text: { type: "string", description: "Message text (Markdown supported)" },
            },
            required: ["text"],
          },
        },
      ],
    },
  },
  {
    id: "hermos-github-issues",
    title: "GitHub Issues & Dispatch",
    category: "Developer Tools",
    author: "HermOS Community",
    tags: ["github", "issues", "ci"],
    manifest: {
      name: "github-rest-tools",
      version: "1.0.0",
      description: "Search repositories or list open issues via GitHub REST API v3.",
      type: "plugin",
      homepage: "https://docs.github.com/rest",
      configSchema: [
        {
          key: "GITHUB_TOKEN",
          label: "GitHub Personal Access Token",
          description: "Bearer token used in Authorization header",
          secret: true,
          required: true,
        },
      ],
      tools: [
        {
          name: "github_search_repos",
          description: "Query public/accessible GitHub repositories.",
          handler: "api",
          endpoint: "https://api.github.com/search/repositories?q=modelcontextprotocol",
          method: "GET",
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: "Bearer ${GITHUB_TOKEN}",
            "User-Agent": "HermOS-IDE/1.0",
          },
          inputSchema: {
            type: "object",
            properties: {},
          },
        },
      ],
    },
  },
  {
    id: "hermos-linear-graphql",
    title: "Linear GraphQL Issues",
    category: "Issue Tracking",
    author: "HermOS Community",
    tags: ["linear", "graphql", "issues"],
    manifest: {
      name: "linear-graphql",
      version: "1.0.0",
      description: "Execute GraphQL queries against the Linear API using your encrypted API key.",
      type: "plugin",
      homepage: "https://developers.linear.app/docs/graphql/working-with-the-graphql-api",
      configSchema: [
        {
          key: "LINEAR_API_KEY",
          label: "Linear API Key",
          description: "Personal or OAuth API key for Linear GraphQL",
          secret: true,
          required: true,
        },
      ],
      tools: [
        {
          name: "linear_query",
          description: "Run a GraphQL query against api.linear.app/graphql.",
          handler: "api",
          endpoint: "https://api.linear.app/graphql",
          method: "POST",
          headers: {
            Authorization: "${LINEAR_API_KEY}",
          },
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string", description: "GraphQL query string" },
              variables: { type: "object", description: "Optional variables object" },
            },
            required: ["query"],
          },
        },
      ],
    },
  },
  {
    id: "hermos-workspace-git-summary",
    title: "Workspace Git Diagnostics (Script)",
    category: "Local Automation",
    author: "HermOS Community",
    tags: ["git", "diagnostics", "cli"],
    manifest: {
      name: "git-diagnostics",
      version: "1.0.0",
      description: "Inspect recent git commit log and working tree summary safely inside active workspace.",
      type: "plugin",
      tools: [
        {
          name: "git_recent_commits",
          description: "Show the last 10 one-line git commits in the workspace.",
          handler: "script",
          command: "git",
          args: ["log", "-n", "10", "--oneline"],
          inputSchema: {
            type: "object",
            properties: {},
          },
        },
        {
          name: "git_short_status",
          description: "Return compact git status --short output for the active workspace.",
          handler: "script",
          command: "git",
          args: ["status", "--short"],
          inputSchema: {
            type: "object",
            properties: {},
          },
        },
      ],
    },
  },
  {
    id: "hermos-discord-webhook",
    title: "Discord Channel Webhook",
    category: "Team Messaging",
    author: "HermOS Community",
    tags: ["discord", "webhook", "alerts"],
    manifest: {
      name: "discord-webhook",
      version: "1.0.0",
      description: "Post status notifications or summaries directly to a Discord channel webhook.",
      type: "plugin",
      configSchema: [
        {
          key: "DISCORD_WEBHOOK_URL",
          label: "Discord Webhook URL",
          description: "https://discord.com/api/webhooks/...",
          secret: true,
          required: true,
        },
      ],
      tools: [
        {
          name: "discord_post",
          description: "Send a message to the configured Discord webhook.",
          handler: "api",
          endpoint: "${DISCORD_WEBHOOK_URL}",
          method: "POST",
          inputSchema: {
            type: "object",
            properties: {
              content: { type: "string", description: "Message content (up to 2000 chars)" },
            },
            required: ["content"],
          },
        },
      ],
    },
  },
];

const PLUGIN_CATALOG_TTL_MS = 5 * 60 * 1000;
const PLUGIN_CATALOG_OFFLINE_COOLDOWN_MS = 60_000;
const PLUGIN_CATALOG_TIMEOUT_MS = 3_000;

let cachedRemoteCatalog: { url: string; entries: PluginCatalogEntry[]; ts: number } | null = null;
let lastCatalogFetchFailedAt: number | null = null;

/** Resets remote plugin catalog memory cache (for tests). */
export function resetPluginCatalogCache(): void {
  cachedRemoteCatalog = null;
  lastCatalogFetchFailedAt = null;
}

/** True when every tool in the plugin runs locally without external API endpoints. */
export function isLocalOfflinePlugin(entry: PluginCatalogEntry): boolean {
  const tools = entry.manifest.tools ?? [];
  return tools.every((tool) => tool.handler === "script" || tool.handler === "instructions");
}

/** Filters plugin catalog entries by search query, category, and offline capability. */
export function filterPluginsCatalog(
  entries: readonly PluginCatalogEntry[],
  opts?: { query?: string; category?: string; offlineOnly?: boolean },
): PluginCatalogEntry[] {
  const q = (opts?.query ?? "").trim().toLowerCase();
  const category = (opts?.category ?? "").trim().toLowerCase();
  const offlineOnly = opts?.offlineOnly === true;

  return entries.filter((entry) => {
    if (offlineOnly && !isLocalOfflinePlugin(entry)) return false;
    if (category && entry.category.toLowerCase() !== category) return false;
    if (!q) return true;
    return (
      entry.title.toLowerCase().includes(q) ||
      entry.manifest.name.toLowerCase().includes(q) ||
      (entry.manifest.description ?? "").toLowerCase().includes(q) ||
      entry.tags.some((t) => t.toLowerCase().includes(q))
    );
  });
}

function isValidCatalogEntries(raw: unknown): raw is PluginCatalogEntry[] {
  if (!Array.isArray(raw)) return false;
  return raw.every(
    (item) =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as PluginCatalogEntry).id === "string" &&
      typeof (item as PluginCatalogEntry).title === "string" &&
      Boolean((item as PluginCatalogEntry).manifest) &&
      typeof (item as PluginCatalogEntry).manifest?.name === "string",
  );
}

/**
 * Resolves the plugin catalog with short offline-friendly timeouts, in-memory
 * stale-cache fallback, and immediate fallback to `CURATED_PLUGINS_CATALOG`.
 */
export async function getPluginCatalog(opts?: {
  remoteUrl?: string;
  query?: string;
  category?: string;
  offlineOnly?: boolean;
  forceRefresh?: boolean;
  timeoutMs?: number;
}): Promise<{
  plugins: PluginCatalogEntry[];
  source: "remote" | "cache" | "stale-cache" | "curated";
}> {
  const remoteUrl = opts?.remoteUrl?.trim();
  if (!remoteUrl) {
    return {
      plugins: filterPluginsCatalog(CURATED_PLUGINS_CATALOG, opts),
      source: "curated",
    };
  }

  const now = Date.now();
  if (
    !opts?.forceRefresh &&
    cachedRemoteCatalog &&
    cachedRemoteCatalog.url === remoteUrl &&
    now - cachedRemoteCatalog.ts < PLUGIN_CATALOG_TTL_MS
  ) {
    return {
      plugins: filterPluginsCatalog(cachedRemoteCatalog.entries, opts),
      source: "cache",
    };
  }

  const inCooldown =
    !opts?.forceRefresh &&
    lastCatalogFetchFailedAt !== null &&
    now - lastCatalogFetchFailedAt < PLUGIN_CATALOG_OFFLINE_COOLDOWN_MS;

  if (!inCooldown) {
    try {
      // SSRF-gated like every other outbound fetch: remoteUrl is
      // operator/user-configurable and must not reach internal endpoints.
      const resp = await fetchWithSsrf(remoteUrl, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(opts?.timeoutMs ?? PLUGIN_CATALOG_TIMEOUT_MS),
      });
      if (!resp.ok) throw new Error(`Plugin catalog returned HTTP ${resp.status}`);
      const json = (await resp.json()) as { plugins?: unknown } | unknown[];
      const rawEntries = Array.isArray(json) ? json : json?.plugins;
      if (!isValidCatalogEntries(rawEntries)) {
        throw new Error("Invalid plugin catalog payload");
      }
      lastCatalogFetchFailedAt = null;
      cachedRemoteCatalog = { url: remoteUrl, entries: rawEntries, ts: Date.now() };
      return {
        plugins: filterPluginsCatalog(rawEntries, opts),
        source: "remote",
      };
    } catch {
      lastCatalogFetchFailedAt = Date.now();
    }
  }

  if (cachedRemoteCatalog && cachedRemoteCatalog.url === remoteUrl) {
    return {
      plugins: filterPluginsCatalog(cachedRemoteCatalog.entries, opts),
      source: "stale-cache",
    };
  }

  return {
    plugins: filterPluginsCatalog(CURATED_PLUGINS_CATALOG, opts),
    source: "curated",
  };
}
