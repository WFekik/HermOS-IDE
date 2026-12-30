import { HomeClient } from "@/components/home-client";

export const dynamic = "force-dynamic";

/** Root entry point — boots directly into the IDE (or lightweight floating mini bar). */
export default async function Home({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const miniParam = Array.isArray(params.mini) ? params.mini[0] : params.mini;
  return <HomeClient initialMiniBar={miniParam === "computer-bar"} />;
}
