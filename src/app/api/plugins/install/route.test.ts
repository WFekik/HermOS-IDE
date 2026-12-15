import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { installZipMock, installManifestMock, installUrlMock } = vi.hoisted(() => ({
  installZipMock: vi.fn(),
  installManifestMock: vi.fn(),
  installUrlMock: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  requireUser: vi.fn().mockResolvedValue({ id: "u1", role: "user" }),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn().mockResolvedValue(null),
  getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
}));

vi.mock("@/lib/plugins/installer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/plugins/installer")>();
  return {
    ...actual,
    installPluginFromZip: installZipMock,
    installPluginFromManifest: installManifestMock,
    installPluginFromUrl: installUrlMock,
  };
});

import { POST } from "./route";
import { MAX_PLUGIN_TOTAL_BYTES } from "@/lib/plugins/installer";

describe("POST /api/plugins/install", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects multipart uploads exceeding MAX_PLUGIN_TOTAL_BYTES", async () => {
    const formData = new FormData();
    formData.append(
      "file",
      new File([new Uint8Array(MAX_PLUGIN_TOTAL_BYTES + 1)], "huge.zip", { type: "application/zip" }),
    );
    const req = new NextRequest("http://127.0.0.1:3000/api/plugins/install", {
      method: "POST",
      body: formData,
    });

    const res = await POST(req);
    expect(res.status).toBe(413);
    expect(installZipMock).not.toHaveBeenCalled();
  });

  it("installs valid JSON manifest payload", async () => {
    installManifestMock.mockResolvedValueOnce({
      row: {
        id: "plug-1",
        name: "slack-webhook",
        description: "Slack",
        type: "plugin",
        version: "1.0.0",
        source: "manifest",
        enabled: true,
        manifest: JSON.stringify({ name: "slack-webhook", tools: [] }),
        config: null,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
      capabilities: { hasExecutableSurface: false },
    });

    const res = await POST(
      new NextRequest("http://127.0.0.1:3000/api/plugins/install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "manifest",
          manifest: { name: "slack-webhook", version: "1.0.0", tools: [] },
        }),
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.plugin.name).toBe("slack-webhook");
  });
});
