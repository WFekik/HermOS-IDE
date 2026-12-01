import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { withErrorHandler, ok } from "@/app/api/_lib/helpers";
import { fetchWithSsrf } from "@/lib/ai/ssrf-fetch";
import { CURATED_SKILLS_CATALOG, type SkillCatalogEntry } from "@/lib/skills/catalog";

export const dynamic = "force-dynamic";

const CACHE_TTL_MS = 10 * 60 * 1000;
const g = globalThis as unknown as {
  __hermosSkillCatalogCache?: { items: SkillCatalogEntry[]; cachedAt: number };
};

async function enrichFromGithubTreeIfOnline(): Promise<SkillCatalogEntry[]> {
  if (g.__hermosSkillCatalogCache && Date.now() - g.__hermosSkillCatalogCache.cachedAt < CACHE_TTL_MS) {
    return g.__hermosSkillCatalogCache.items;
  }

  const items = [...CURATED_SKILLS_CATALOG];
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    try {
      const res = await fetchWithSsrf(
        "https://api.github.com/repos/anthropics/skills/contents/skills",
        {
          headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "HermOS-IDE/1.0",
          },
          signal: controller.signal,
        },
      );
      if (res.ok) {
        const list = (await res.json()) as Array<{ name?: string; type?: string; html_url?: string }>;
        if (Array.isArray(list)) {
          const existing = new Set(items.map((i) => i.name));
          for (const entry of list) {
            if (entry.type !== "dir" || !entry.name || existing.has(entry.name)) continue;
            items.push({
              id: `anthropics/skills/${entry.name}`,
              name: entry.name,
              title: `${entry.name} (Anthropic Skills)`,
              description: `Official skill from anthropics/skills/${entry.name}. Click Install to fetch SKILL.md from GitHub.`,
              author: "anthropics",
              category: "GitHub Live",
              sourceUrl: entry.html_url || `https://github.com/anthropics/skills/tree/main/skills/${entry.name}`,
              rawUrl: `https://raw.githubusercontent.com/anthropics/skills/main/skills/${entry.name}/SKILL.md`,
              tags: ["github", "anthropics"],
              allowedTools: [],
              skillMarkdown: "",
            });
          }
        }
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Offline fallback is expected in airgapped sandboxes.
  }

  g.__hermosSkillCatalogCache = { items, cachedAt: Date.now() };
  return items;
}

export const GET = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();
  const limited = await withRateLimit(req, `skills-catalog:${user.id}`, {
    capacity: 30,
    refillPerSec: 0.5,
  });
  if (limited) return limited;

  const { searchParams } = new URL(req.url);
  const query = (searchParams.get("q") ?? "").trim().toLowerCase();
  const category = (searchParams.get("category") ?? "").trim().toLowerCase();

  const catalog = await enrichFromGithubTreeIfOnline();
  const filtered = catalog.filter((item) => {
    if (category && item.category.toLowerCase() !== category) return false;
    if (!query) return true;
    return (
      item.name.toLowerCase().includes(query) ||
      item.title.toLowerCase().includes(query) ||
      item.description.toLowerCase().includes(query) ||
      item.tags.some((t) => t.toLowerCase().includes(query))
    );
  });

  return ok({ skills: filtered, total: filtered.length });
});
