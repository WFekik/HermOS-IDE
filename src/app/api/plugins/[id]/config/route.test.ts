import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { findUniqueMock, updateMock, upsertMock } = vi.hoisted(() => ({
  findUniqueMock: vi.fn(),
  updateMock: vi.fn(),
  upsertMock: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  requireUser: vi.fn().mockResolvedValue({ id: "u1", role: "user" }),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn().mockResolvedValue(null),
  getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
}));

vi.mock("@/lib/encryption", () => ({
  encrypt: (val: string) => `enc:${val}`,
  tryDecryptJson: (val: string | null) => {
    if (!val) return undefined;
    const raw = val.startsWith("enc:") ? val.slice(4) : val;
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  },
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
      findUnique: findUniqueMock,
      update: updateMock,
      upsert: upsertMock,
    },
  },
}));

import { PATCH, POST } from "./route";

describe("/api/plugins/[id]/config", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("merges against existing user-owned override row when saving a system plugin by system id", async () => {
    const systemRow = {
      id: "sys-plugin-1",
      userId: "sys-1",
      name: "slack-webhook",
      description: "Slack",
      type: "plugin",
      version: "1.1.0",
      source: "curated",
      enabled: true,
      manifest: JSON.stringify({
        configSchema: [
          { key: "SLACK_WEBHOOK_URL", secret: true },
          { key: "CHANNEL", secret: false },
        ],
      }),
      config: null,
      createdAt: new Date("2026-01-01T00:00:00Z"),
    };
    const userOverrideRow = {
      ...systemRow,
      id: "user-override-1",
      userId: "u1",
      config: 'enc:{"SLACK_WEBHOOK_URL":"https://hooks.slack.com/services/REAL/SECRET/1234","CHANNEL":"#general"}',
    };

    findUniqueMock
      .mockResolvedValueOnce(systemRow)
      .mockResolvedValueOnce(userOverrideRow);

    upsertMock.mockImplementationOnce(async ({ update }: { update: { config: string } }) => ({
      ...userOverrideRow,
      config: update.config,
    }));

    const res = await POST(
      new NextRequest("http://127.0.0.1:3000/api/plugins/sys-plugin-1/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          config: {
            SLACK_WEBHOOK_URL: "••••1234",
            CHANNEL: "#alerts",
          },
        }),
      }),
      { params: Promise.resolve({ id: "sys-plugin-1" }) },
    );

    expect(res.status).toBe(200);
    expect(upsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId_name: { userId: "u1", name: "slack-webhook" } },
        update: {
          config: 'enc:{"SLACK_WEBHOOK_URL":"https://hooks.slack.com/services/REAL/SECRET/1234","CHANNEL":"#alerts"}',
        },
      }),
    );
  });

  it("updates user-owned plugin config directly via PATCH", async () => {
    const userRow = {
      id: "plug-u1",
      userId: "u1",
      name: "custom-plug",
      description: "Custom",
      type: "plugin",
      version: "1.0.0",
      source: "local",
      enabled: true,
      manifest: null,
      config: 'enc:{"API_KEY":"secret_9999"}',
      createdAt: new Date("2026-01-01T00:00:00Z"),
    };
    findUniqueMock.mockResolvedValueOnce(userRow);
    updateMock.mockResolvedValueOnce({
      ...userRow,
      config: 'enc:{"API_KEY":"secret_9999","ENV":"prod"}',
    });

    const res = await PATCH(
      new NextRequest("http://127.0.0.1:3000/api/plugins/plug-u1/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config: { ENV: "prod" } }),
      }),
      { params: Promise.resolve({ id: "plug-u1" }) },
    );
    expect(res.status).toBe(200);
    expect(updateMock).toHaveBeenCalledWith({
      where: { id: "plug-u1" },
      data: { config: 'enc:{"API_KEY":"secret_9999","ENV":"prod"}' },
    });
  });
});
