import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { upsertMock, findManyMock } = vi.hoisted(() => ({
  upsertMock: vi.fn(),
  findManyMock: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  requireUser: vi.fn().mockResolvedValue({ id: "u1", role: "user" }),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn().mockResolvedValue(null),
  getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
}));

vi.mock("@/lib/seed", () => ({
  seedIfNeeded: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/encryption", () => ({
  encrypt: (v: string) => `enc:${v}`,
  tryDecryptJson: () => undefined,
  maskRecord: () => ({}),
  maskKey: (v: string) => `••••${v.slice(-4)}`,
}));

vi.mock("@/lib/integrations-cache", () => ({
  bumpIntegrationsVersion: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    user: {
      findUnique: vi.fn().mockResolvedValue({ id: "sys-1" }),
    },
    plugin: {
      findMany: findManyMock,
      upsert: upsertMock,
    },
  },
}));

import { POST } from "./route";

describe("POST /api/plugins", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    upsertMock.mockImplementation(async ({ create }: { create: Record<string, unknown> }) => ({
      id: "plug-1",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      ...create,
    }));
  });

  it("rejects invalid plugin manifests via hermosPluginManifestSchema", async () => {
    const res = await POST(
      new NextRequest("http://127.0.0.1:3000/api/plugins", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "bad-plugin",
          manifest: {
            name: "bad-plugin",
            tools: [{ name: "t1", handler: "invalid-handler" }],
          },
        }),
      }),
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/Invalid plugin manifest/i);
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it("accepts and stores valid plugin manifests validated by hermosPluginManifestSchema", async () => {
    const res = await POST(
      new NextRequest("http://127.0.0.1:3000/api/plugins", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "good-plugin",
          description: "Valid plugin",
          manifest: {
            tools: [
              {
                name: "ping",
                description: "Ping",
                handler: "api",
                endpoint: "https://api.example.com/ping",
              },
            ],
          },
        }),
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.plugin.name).toBe("good-plugin");
    expect(upsertMock).toHaveBeenCalledTimes(1);
  });
});
