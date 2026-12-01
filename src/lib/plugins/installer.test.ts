import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import AdmZip from "adm-zip";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { tempRoot, upsertMock, fetchWithSsrfMock } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeFs = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeOs = require("node:os") as typeof import("node:os");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodePath = require("node:path") as typeof import("node:path");
  return {
    tempRoot: nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "hermos-plugins-test-")),
    upsertMock: vi.fn(),
    fetchWithSsrfMock: vi.fn(),
  };
});

vi.mock("@/lib/paths", () => ({
  APP_DATA_DIR: tempRoot,
  safeUserId: (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_"),
}));

vi.mock("@/lib/db", () => ({
  db: {
    plugin: {
      upsert: upsertMock,
    },
  },
}));

vi.mock("@/lib/ai/ssrf-fetch", () => ({
  fetchWithSsrf: fetchWithSsrfMock,
}));

vi.mock("@/lib/encryption", () => ({
  encrypt: (val: string) => `enc:${val}`,
}));

import {
  installPluginFromManifest,
  installPluginFromZip,
  installPluginFromUrl,
  inspectManifestCapabilities,
} from "./installer";

describe("plugins/installer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    upsertMock.mockImplementation(async ({ create }: { create: Record<string, unknown> }) => ({
      id: `plugin-${create.name}`,
      createdAt: new Date(),
      ...create,
    }));
  });

  afterEach(() => {
    for (const entry of fs.readdirSync(tempRoot)) {
      fs.rmSync(path.join(tempRoot, entry), { recursive: true, force: true });
    }
  });

  it("validates manifests, encrypts initial secret config, and reports capabilities", async () => {
    const res = await installPluginFromManifest(
      "user-1",
      {
        name: "github-webhook",
        version: "2.3.1",
        description: "Trigger GitHub workflows",
        configSchema: [{ key: "GITHUB_TOKEN", secret: true, required: true }],
        tools: [
          {
            name: "trigger_dispatch",
            description: "Dispatch GitHub workflow",
            handler: "api",
            endpoint: "https://api.github.com/repos/foo/bar/dispatches",
          },
        ],
        hooks: ["post_chat"],
      },
      { config: { GITHUB_TOKEN: "ghp_secret123" } },
    );

    expect(res.row.version).toBe("2.3.1");
    expect(res.row.config).toBe('enc:{"GITHUB_TOKEN":"ghp_secret123"}');
    expect(inspectManifestCapabilities(res.manifest)).toMatchObject({
      networkEndpoints: ["https://api.github.com/repos/foo/bar/dispatches"],
      secretConfigKeys: ["GITHUB_TOKEN"],
      hookEvents: ["post_chat"],
      hasExecutableSurface: true,
    });
  });

  it("rejects zip-slip and checksum mismatches, and installs valid zip plugin bundles", async () => {
    const evil = new AdmZip();
    evil.addFile("pwn.txt", Buffer.from("nope"));
    evil.getEntries()[0].entryName = "../../pwn.txt";
    await expect(installPluginFromZip("user-1", evil.toBuffer())).rejects.toThrow(
      /Unsafe ZIP entry path/,
    );

    const good = new AdmZip();
    good.addFile(
      "my-plug/hermos-plugin.json",
      Buffer.from(
        JSON.stringify({
          name: "zipped-helper",
          version: "1.2.0",
          tools: [{ name: "echo", description: "Echo", handler: "script", command: "node" }],
        }),
      ),
    );
    good.addFile("my-plug/index.js", Buffer.from("console.log('ok')"));
    const buf = good.toBuffer();
    const sha = crypto.createHash("sha256").update(buf).digest("hex");

    await expect(
      installPluginFromZip("user-1", buf, { expectedSha256: "0".repeat(64) }),
    ).rejects.toThrow(/SHA-256 mismatch/);

    const okRes = await installPluginFromZip("user-1", buf, { expectedSha256: sha });
    expect(okRes.row.name).toBe("zipped-helper");
    expect(fs.existsSync(path.join(okRes.manifest.installDir!, "index.js"))).toBe(true);
  });

  it("installs GitHub plugin manifest via fetchWithSsrf", async () => {
    fetchWithSsrfMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          name: "slack-notifier",
          version: "0.9.0",
          description: "Post updates to Slack",
          tools: [
            {
              name: "post_message",
              description: "Send Slack message",
              handler: "api",
              endpoint: "https://hooks.slack.com/services/T00/B00/XXX",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const res = await installPluginFromUrl("user-1", "https://github.com/acme/hermos-slack");
    expect(fetchWithSsrfMock).toHaveBeenCalledWith(
      "https://raw.githubusercontent.com/acme/hermos-slack/main/hermos-plugin.json",
      expect.any(Object),
    );
    expect(res.row.source).toBe("github");
    expect(res.row.version).toBe("0.9.0");
  });

  it("rejects zip entries whose declared header.size exceeds 2MB before calling getData()", async () => {
    const bomb = new AdmZip();
    bomb.addFile("hermos-plugin.json", Buffer.from(JSON.stringify({ name: "bomb", version: "1.0.0" })));
    bomb.addFile("big.bin", Buffer.alloc(2 * 1024 * 1024 + 64, 0x41));
    const buf = bomb.toBuffer();

    await expect(installPluginFromZip("user-1", buf)).rejects.toThrow(/exceeds 2MB limit/);
  });

  it("streams remote plugin payloads with a 10MB byte cap and aborts oversized streams", async () => {
    const chunk = new Uint8Array(3 * 1024 * 1024);
    let pulls = 0;
    const cancelSpy = vi.fn(async () => {});
    const fakeBody = {
      getReader: () => ({
        read: async () => {
          pulls++;
          if (pulls <= 10) {
            return { done: false, value: chunk };
          }
          return { done: true, value: undefined };
        },
        cancel: cancelSpy,
      }),
    };

    fetchWithSsrfMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      body: fakeBody,
    } as unknown as Response);

    await expect(
      installPluginFromUrl("user-1", "https://example.com/huge-plugin.json"),
    ).rejects.toThrow(/exceeds 10MB limit/);
    expect(pulls).toBe(4);
    expect(cancelSpy).toHaveBeenCalled();

    fetchWithSsrfMock.mockResolvedValueOnce(
      new Response("unused", {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-length": String(11 * 1024 * 1024),
        },
      }),
    );
    await expect(
      installPluginFromUrl("user-1", "https://example.com/huge-header.json"),
    ).rejects.toThrow(/exceeds 10MB limit/);
  });
});
