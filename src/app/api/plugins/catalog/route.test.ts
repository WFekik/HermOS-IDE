import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/session", () => ({
  requireUser: vi.fn().mockResolvedValue({ id: "u1", role: "user" }),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn().mockResolvedValue(null),
  getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
}));

import { GET } from "./route";

describe("GET /api/plugins/catalog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns full curated catalog and filters by q and category", async () => {
    const allRes = await GET(new NextRequest("http://127.0.0.1:3000/api/plugins/catalog"));
    expect(allRes.status).toBe(200);
    const allBody = await allRes.json();
    expect(allBody.total).toBeGreaterThanOrEqual(5);

    const slackRes = await GET(
      new NextRequest("http://127.0.0.1:3000/api/plugins/catalog?q=slack&category=Team%20Messaging"),
    );
    expect(slackRes.status).toBe(200);
    const slackBody = await slackRes.json();
    expect(slackBody.plugins).toHaveLength(1);
    expect(slackBody.plugins[0].manifest.name).toBe("slack-webhook");
  });
});
