import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { withErrorHandler, ok } from "@/app/api/_lib/helpers";
import { CURATED_PLUGINS_CATALOG } from "@/lib/plugins/catalog";

export const dynamic = "force-dynamic";

export const GET = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();
  const limited = await withRateLimit(req, `plugins-catalog:${user.id}`, {
    capacity: 30,
    refillPerSec: 0.5,
  });
  if (limited) return limited;

  const { searchParams } = new URL(req.url);
  const q = (searchParams.get("q") ?? "").trim().toLowerCase();
  const category = (searchParams.get("category") ?? "").trim().toLowerCase();

  const items = CURATED_PLUGINS_CATALOG.filter((entry) => {
    if (category && entry.category.toLowerCase() !== category) return false;
    if (!q) return true;
    return (
      entry.title.toLowerCase().includes(q) ||
      entry.manifest.name.toLowerCase().includes(q) ||
      (entry.manifest.description ?? "").toLowerCase().includes(q) ||
      entry.tags.some((t) => t.toLowerCase().includes(q))
    );
  });

  return ok({ plugins: items, total: items.length });
});
