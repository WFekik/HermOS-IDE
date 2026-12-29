/**
 * Deterministic brand resolution for MCP servers, plugins, and skills.
 * Pure module safe for client and server usage (zero external network fetches).
 */

export type IntegrationBrand =
  | "github"
  | "slack"
  | "linear"
  | "discord"
  | "notion"
  | "figma"
  | "postgres"
  | "sqlite"
  | "redis"
  | "mongodb"
  | "mysql"
  | "supabase"
  | "stripe"
  | "sentry"
  | "cloudflare"
  | "vercel"
  | "docker"
  | "kubernetes"
  | "playwright"
  | "puppeteer"
  | "brave"
  | "context7"
  | "atlassian"
  | "google"
  | "google-drive"
  | "gmail"
  | "aws"
  | "microsoft"
  | "huggingface"
  | "datadog"
  | "firecrawl"
  | "perplexity"
  | "zapier"
  | "git"
  | "openai"
  | "anthropic"
  | "filesystem"
  | "memory"
  | "sequential-thinking"
  | "webhook"
  | "mcp"
  | "neutral";

export interface IntegrationBrandHints {
  id?: string | null;
  name?: string | null;
  title?: string | null;
  packageName?: string | null;
  url?: string | null;
  repositoryUrl?: string | null;
  homepage?: string | null;
  tags?: readonly string[] | null;
  kind?: "mcp" | "plugin" | "skill";
}

interface BrandRule {
  brand: IntegrationBrand;
  tokens: readonly string[];
}

const EXACT_NAME_MAP: Readonly<Record<string, IntegrationBrand>> = {
  github: "github",
  "github-rest-tools": "github",
  "server-github": "github",
  slack: "slack",
  "slack-webhook": "slack",
  "server-slack": "slack",
  linear: "linear",
  "linear-graphql": "linear",
  discord: "discord",
  "discord-webhook": "discord",
  notion: "notion",
  figma: "figma",
  postgres: "postgres",
  postgresql: "postgres",
  "server-postgres": "postgres",
  sqlite: "sqlite",
  "server-sqlite": "sqlite",
  redis: "redis",
  mongodb: "mongodb",
  mongo: "mongodb",
  mysql: "mysql",
  supabase: "supabase",
  stripe: "stripe",
  sentry: "sentry",
  cloudflare: "cloudflare",
  vercel: "vercel",
  docker: "docker",
  kubernetes: "kubernetes",
  k8s: "kubernetes",
  playwright: "playwright",
  puppeteer: "puppeteer",
  "server-puppeteer": "puppeteer",
  brave: "brave",
  "brave-search": "brave",
  "server-brave-search": "brave",
  context7: "context7",
  upstash: "context7",
  jira: "atlassian",
  confluence: "atlassian",
  atlassian: "atlassian",
  "google-drive": "google-drive",
  gdrive: "google-drive",
  gmail: "gmail",
  google: "google",
  "google-maps": "google",
  aws: "aws",
  amazon: "aws",
  microsoft: "microsoft",
  azure: "microsoft",
  huggingface: "huggingface",
  hf: "huggingface",
  datadog: "datadog",
  firecrawl: "firecrawl",
  perplexity: "perplexity",
  tavily: "perplexity",
  exa: "perplexity",
  zapier: "zapier",
  git: "git",
  "git-diagnostics": "git",
  "server-git": "git",
  openai: "openai",
  anthropic: "anthropic",
  claude: "anthropic",
  filesystem: "filesystem",
  "server-filesystem": "filesystem",
  memory: "memory",
  "server-memory": "memory",
  "sequential-thinking": "sequential-thinking",
  "server-sequential-thinking": "sequential-thinking",
  webhook: "webhook",
  "custom-webhook": "webhook",
  fetch: "webhook",
  "server-fetch": "webhook",
};

const BRAND_RULES: readonly BrandRule[] = [
  { brand: "google-drive", tokens: ["google-drive", "gdrive", "drive.google"] },
  { brand: "gmail", tokens: ["gmail", "mail.google"] },
  { brand: "github", tokens: ["github", "octokit"] },
  { brand: "slack", tokens: ["slack", "hooks.slack.com"] },
  { brand: "linear", tokens: ["linear", "api.linear.app"] },
  { brand: "discord", tokens: ["discord", "discord.com/api/webhooks"] },
  { brand: "notion", tokens: ["notion"] },
  { brand: "figma", tokens: ["figma"] },
  { brand: "postgres", tokens: ["postgres", "postgresql", "psql"] },
  { brand: "sqlite", tokens: ["sqlite", "libsql"] },
  { brand: "redis", tokens: ["redis"] },
  { brand: "mongodb", tokens: ["mongodb", "mongoose", "mongo"] },
  { brand: "mysql", tokens: ["mysql", "mariadb"] },
  { brand: "supabase", tokens: ["supabase"] },
  { brand: "stripe", tokens: ["stripe"] },
  { brand: "sentry", tokens: ["sentry"] },
  { brand: "cloudflare", tokens: ["cloudflare", "wrangler"] },
  { brand: "vercel", tokens: ["vercel"] },
  { brand: "docker", tokens: ["docker", "oci"] },
  { brand: "kubernetes", tokens: ["kubernetes", "k8s", "kubectl", "helm"] },
  { brand: "playwright", tokens: ["playwright"] },
  { brand: "puppeteer", tokens: ["puppeteer"] },
  { brand: "brave", tokens: ["brave-search", "brave"] },
  { brand: "context7", tokens: ["context7", "upstash"] },
  { brand: "atlassian", tokens: ["atlassian", "jira", "confluence"] },
  { brand: "datadog", tokens: ["datadog"] },
  { brand: "firecrawl", tokens: ["firecrawl"] },
  { brand: "perplexity", tokens: ["perplexity", "tavily", "exa"] },
  { brand: "zapier", tokens: ["zapier"] },
  { brand: "huggingface", tokens: ["huggingface", "hugging-face"] },
  { brand: "aws", tokens: ["amazonaws", "aws", "bedrock", "s3"] },
  { brand: "microsoft", tokens: ["microsoft", "azure", "outlook"] },
  { brand: "google", tokens: ["google", "googleapis", "gemini"] },
  { brand: "openai", tokens: ["openai", "chatgpt"] },
  { brand: "anthropic", tokens: ["anthropic", "claude"] },
  { brand: "sequential-thinking", tokens: ["sequential-thinking", "sequentialthinking"] },
  { brand: "memory", tokens: ["knowledge-graph", "server-memory", "memory"] },
  { brand: "filesystem", tokens: ["filesystem", "server-filesystem"] },
  { brand: "git", tokens: ["git-diagnostics", "server-git", "git"] },
  { brand: "webhook", tokens: ["webhook", "http-fetch", "server-fetch", "fetch"] },
];

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function matchesToken(text: string, token: string): boolean {
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRe(token)}(?:$|[^a-z0-9])`);
  return re.test(text);
}

/**
 * Resolves the canonical brand logo key for an MCP server, plugin, or skill.
 */
export function resolveIntegrationBrand(hints: IntegrationBrandHints | string | null | undefined): IntegrationBrand {
  if (!hints) return "neutral";
  const normalized: IntegrationBrandHints =
    typeof hints === "string" ? { name: hints } : hints;

  const exactCandidates = [normalized.name, normalized.id]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim().toLowerCase());

  for (const raw of exactCandidates) {
    const direct = EXACT_NAME_MAP[raw];
    if (direct) return direct;
    const tail = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
    const byTail = EXACT_NAME_MAP[tail];
    if (byTail) return byTail;
  }

  const orderedTexts = [
    normalized.name,
    normalized.packageName,
    normalized.title,
    normalized.id,
    ...(normalized.tags ?? []),
    normalized.url,
    normalized.homepage,
    normalized.repositoryUrl,
  ]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.toLowerCase());

  for (const text of orderedTexts) {
    for (const rule of BRAND_RULES) {
      if (rule.tokens.some((tok) => matchesToken(text, tok))) {
        // Avoid mislabeling unrelated integrations hosted on github.com as GitHub itself.
        if (
          rule.brand === "github" &&
          text === normalized.repositoryUrl?.toLowerCase()
        ) {
          continue;
        }
        return rule.brand;
      }
    }
  }

  if (normalized.kind === "mcp") return "mcp";
  return "neutral";
}

/** Human-friendly label for a resolved integration brand. */
export const INTEGRATION_BRAND_LABELS: Readonly<Record<IntegrationBrand, string>> = {
  github: "GitHub",
  slack: "Slack",
  linear: "Linear",
  discord: "Discord",
  notion: "Notion",
  figma: "Figma",
  postgres: "PostgreSQL",
  sqlite: "SQLite",
  redis: "Redis",
  mongodb: "MongoDB",
  mysql: "MySQL",
  supabase: "Supabase",
  stripe: "Stripe",
  sentry: "Sentry",
  cloudflare: "Cloudflare",
  vercel: "Vercel",
  docker: "Docker",
  kubernetes: "Kubernetes",
  playwright: "Playwright",
  puppeteer: "Puppeteer",
  brave: "Brave Search",
  context7: "Context7",
  atlassian: "Atlassian",
  google: "Google",
  "google-drive": "Google Drive",
  gmail: "Gmail",
  aws: "AWS",
  microsoft: "Microsoft",
  huggingface: "Hugging Face",
  datadog: "Datadog",
  firecrawl: "Firecrawl",
  perplexity: "Perplexity",
  zapier: "Zapier",
  git: "Git",
  openai: "OpenAI",
  anthropic: "Anthropic",
  filesystem: "Filesystem",
  memory: "Memory",
  "sequential-thinking": "Sequential Thinking",
  webhook: "Webhook",
  mcp: "MCP",
  neutral: "Integration",
};
