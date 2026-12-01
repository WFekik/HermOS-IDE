export interface McpRegistryEnvVar {
  name: string;
  description?: string;
  isRequired?: boolean;
  isSecret?: boolean;
  default?: string;
}

export interface McpRegistryServerEntry {
  id: string;
  name: string;
  title: string;
  description: string;
  version: string;
  transport: "stdio" | "sse" | "streamable-http";
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  envVars: McpRegistryEnvVar[];
  repositoryUrl?: string;
  websiteUrl?: string;
  packageName?: string;
  registryType?: string;
  official?: boolean;
}

/**
 * Curated real MCP servers from the official modelcontextprotocol / partner ecosystem
 * used when offline (e.g. airgapped Windows sandbox) or when the public registry is unreachable.
 */
export const CURATED_MCP_FALLBACK: McpRegistryServerEntry[] = [
  {
    id: "io.github.modelcontextprotocol/server-filesystem",
    name: "filesystem",
    title: "Filesystem (Official)",
    description: "Secure file operations with configurable allowed directories via stdio.",
    version: "latest",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "${WORKSPACE_DIR}"],
    envVars: [],
    packageName: "@modelcontextprotocol/server-filesystem",
    registryType: "npm",
    repositoryUrl: "https://github.com/modelcontextprotocol/servers",
    official: true,
  },
  {
    id: "io.github.modelcontextprotocol/server-github",
    name: "github",
    title: "GitHub (Official)",
    description: "Repository management, issues, pull requests, and code search via GitHub API.",
    version: "latest",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    envVars: [
      {
        name: "GITHUB_PERSONAL_ACCESS_TOKEN",
        description: "GitHub Personal Access Token with repo read/write scope",
        isRequired: true,
        isSecret: true,
      },
    ],
    packageName: "@modelcontextprotocol/server-github",
    registryType: "npm",
    repositoryUrl: "https://github.com/modelcontextprotocol/servers",
    official: true,
  },
  {
    id: "io.github.modelcontextprotocol/server-memory",
    name: "memory",
    title: "Knowledge Graph Memory (Official)",
    description: "Persistent entity-relation knowledge graph memory stored locally.",
    version: "latest",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-memory"],
    envVars: [],
    packageName: "@modelcontextprotocol/server-memory",
    registryType: "npm",
    repositoryUrl: "https://github.com/modelcontextprotocol/servers",
    official: true,
  },
  {
    id: "io.github.modelcontextprotocol/server-sequential-thinking",
    name: "sequential-thinking",
    title: "Sequential Thinking (Official)",
    description: "Structured step-by-step problem solving and hypothesis verification tool.",
    version: "latest",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-sequential-thinking"],
    envVars: [],
    packageName: "@modelcontextprotocol/server-sequential-thinking",
    registryType: "npm",
    repositoryUrl: "https://github.com/modelcontextprotocol/servers",
    official: true,
  },
  {
    id: "io.github.modelcontextprotocol/server-postgres",
    name: "postgres",
    title: "PostgreSQL (Official)",
    description: "Read-only SQL schema inspection and query execution against PostgreSQL.",
    version: "latest",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-postgres", "${POSTGRES_CONNECTION_STRING}"],
    envVars: [
      {
        name: "POSTGRES_CONNECTION_STRING",
        description: "PostgreSQL connection URI (e.g. postgresql://user:pass@localhost:5432/db)",
        isRequired: true,
        isSecret: true,
      },
    ],
    packageName: "@modelcontextprotocol/server-postgres",
    registryType: "npm",
    repositoryUrl: "https://github.com/modelcontextprotocol/servers",
    official: true,
  },
  {
    id: "io.github.modelcontextprotocol/server-brave-search",
    name: "brave-search",
    title: "Brave Search (Official)",
    description: "Web and local search powered by the Brave Search API.",
    version: "latest",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-brave-search"],
    envVars: [
      {
        name: "BRAVE_API_KEY",
        description: "Brave Search API subscription key",
        isRequired: true,
        isSecret: true,
      },
    ],
    packageName: "@modelcontextprotocol/server-brave-search",
    registryType: "npm",
    repositoryUrl: "https://github.com/modelcontextprotocol/servers",
    official: true,
  },
  {
    id: "io.github.playwright/mcp",
    name: "playwright",
    title: "Playwright Browser MCP",
    description: "Fast accessibility-tree browser automation and inspection powered by Playwright.",
    version: "latest",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@playwright/mcp@latest"],
    envVars: [],
    packageName: "@playwright/mcp",
    registryType: "npm",
    repositoryUrl: "https://github.com/microsoft/playwright-mcp",
    official: true,
  },
  {
    id: "io.github.upstash/context7-mcp",
    name: "context7",
    title: "Context7 Docs MCP",
    description: "Up-to-date library documentation and code examples fetched directly from source.",
    version: "latest",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@upstash/context7-mcp"],
    envVars: [],
    packageName: "@upstash/context7-mcp",
    registryType: "npm",
    repositoryUrl: "https://github.com/upstash/context7",
    official: false,
  },
];

const CLOUD_REQUIRED_ENV_VARS = new Set([
  "GITHUB_PERSONAL_ACCESS_TOKEN",
  "BRAVE_API_KEY",
]);

/**
 * True when a curated MCP server entry can run locally/offline without
 * requiring cloud search/API credentials.
 */
export function isOfflineFriendlyMcpServer(entry: McpRegistryServerEntry): boolean {
  if (entry.transport !== "stdio") {
    return /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(entry.url ?? "");
  }
  if (entry.envVars.some((v) => CLOUD_REQUIRED_ENV_VARS.has(v.name))) return false;
  return entry.name !== "context7" && entry.name !== "playwright";
}

/** Filters curated offline MCP fallback entries by query, transport, and offline capability. */
export function filterMcpFallback(
  query = "",
  transportFilter = "",
  opts?: { offlineOnly?: boolean },
): McpRegistryServerEntry[] {
  const q = query.trim().toLowerCase();
  const offlineOnly = opts?.offlineOnly === true;
  return CURATED_MCP_FALLBACK.filter((entry) => {
    if (offlineOnly && !isOfflineFriendlyMcpServer(entry)) return false;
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
