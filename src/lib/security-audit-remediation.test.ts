import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { enforceLoopbackRequest, toMcpServerDTO } from "@/app/api/_lib/helpers";
import { encrypt, decrypt, tryDecryptJson, maskRecord, maskKey } from "@/lib/encryption";
import { DEFAULT_PERMISSIONS, evaluatePermission, actionForTool } from "@/lib/permissions-core";
import { checkUrlHost } from "@/lib/ssrf";
import { NextRequest } from "next/server";

describe("Security Audit Remediation Regression Suite", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe("1. Remote Bind & Host Enforcement", () => {
    it("strictly blocks external 0.0.0.0 bind even if HERMOS_ALLOW_REMOTE=true is set", () => {
      process.env.HOSTNAME = "0.0.0.0";
      (process.env as any).HERMOS_ALLOW_REMOTE = "true";

      const req = new NextRequest("http://127.0.0.1:3000/api/terminal/run", {
        headers: { host: "127.0.0.1:3000" },
      });

      const res = enforceLoopbackRequest(req);
      expect(res).not.toBeNull();
      expect(res?.status).toBe(403);
    });

    it("strictly blocks non-loopback external IP bind", () => {
      process.env.HOSTNAME = "192.168.1.100";
      const req = new NextRequest("http://192.168.1.100:3000/api/terminal/run", {
        headers: { host: "192.168.1.100:3000" },
      });

      const res = enforceLoopbackRequest(req);
      expect(res).not.toBeNull();
      expect(res?.status).toBe(403);
    });

    it("fails closed when HOSTNAME is unset, even outside production", () => {
      delete process.env.HOSTNAME;
      const req = new NextRequest("http://127.0.0.1:3000/api/terminal/run", {
        headers: { host: "127.0.0.1:3000" },
      });

      const res = enforceLoopbackRequest(req);
      expect(res).not.toBeNull();
      expect(res?.status).toBe(403);
    });

    it("allows local loopback binding (127.0.0.1)", () => {
      process.env.HOSTNAME = "127.0.0.1";
      const req = new NextRequest("http://127.0.0.1:3000/api/auth/me", {
        headers: { host: "127.0.0.1:3000" },
      });

      const res = enforceLoopbackRequest(req);
      expect(res).toBeNull();
    });

    it("TRUST_PROXY honors the right-most XFF hop, not the forgeable left-most", () => {
      process.env.HOSTNAME = "127.0.0.1";
      process.env.TRUST_PROXY = "true";
      try {
        // Left-most entry claims loopback but the real peer (right-most) is external.
        const spoofed = new NextRequest("http://127.0.0.1:3000/api/terminal/run", {
          headers: { host: "127.0.0.1:3000", "x-forwarded-for": "127.0.0.1, 203.0.113.9" },
        });
        expect(enforceLoopbackRequest(spoofed)?.status).toBe(403);

        // Genuine local peer behind a proxy: right-most hop is loopback.
        const local = new NextRequest("http://127.0.0.1:3000/api/auth/me", {
          headers: { host: "127.0.0.1:3000", "x-forwarded-for": "203.0.113.9, 127.0.0.1" },
        });
        expect(enforceLoopbackRequest(local)).toBeNull();
      } finally {
        delete process.env.TRUST_PROXY;
      }
    });

    it("peer-IP check accepts every IPv4-mapped IPv6 loopback spelling and rejects hostnames", () => {
      process.env.HOSTNAME = "127.0.0.1";
      process.env.TRUST_PROXY = "true";
      try {
        const withXff = (ip: string) =>
          new NextRequest("http://127.0.0.1:3000/api/auth/me", {
            headers: { host: "127.0.0.1:3000", "x-real-ip": ip },
          });
        expect(enforceLoopbackRequest(withXff("::ffff:127.0.0.1"))).toBeNull();
        expect(enforceLoopbackRequest(withXff("::ffff:7f00:1"))).toBeNull();
        expect(enforceLoopbackRequest(withXff("0:0:0:0:0:ffff:127.0.0.1"))).toBeNull();
        expect(enforceLoopbackRequest(withXff("evil.example"))?.status).toBe(403);
        expect(enforceLoopbackRequest(withXff("::ffff:203.0.113.9"))?.status).toBe(403);
        // Four tail groups is not an IPv4 mapping — must not be read as loopback.
        expect(enforceLoopbackRequest(withXff("0:0:0:ffff:7f00:0:0:1"))?.status).toBe(403);
      } finally {
        delete process.env.TRUST_PROXY;
      }
    });
  });

  describe("1b. Instance-token authentication", () => {
    const TOKEN = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const req = (path: string, headers: Record<string, string> = {}) =>
      new NextRequest(`http://127.0.0.1:3000${path}`, {
        headers: { host: "127.0.0.1:3000", ...headers },
      });

    afterEach(() => {
      delete process.env.HERMOS_INSTANCE_TOKEN;
    });

    it("rejects privileged requests with no token when a token is configured", () => {
      process.env.HOSTNAME = "127.0.0.1";
      process.env.HERMOS_INSTANCE_TOKEN = TOKEN;
      const res = enforceLoopbackRequest(req("/api/terminal/run"));
      expect(res?.status).toBe(401);
    });

    it("rejects a wrong-length or mismatched token", () => {
      process.env.HOSTNAME = "127.0.0.1";
      process.env.HERMOS_INSTANCE_TOKEN = TOKEN;
      expect(
        enforceLoopbackRequest(req("/api/terminal/run", { "x-hermos-instance-token": "short" }))
          ?.status,
      ).toBe(401);
      expect(
        enforceLoopbackRequest(
          req("/api/terminal/run", { "x-hermos-instance-token": "f".repeat(TOKEN.length) }),
        )?.status,
      ).toBe(401);
    });

    it("accepts the matching token on privileged routes", () => {
      process.env.HOSTNAME = "127.0.0.1";
      process.env.HERMOS_INSTANCE_TOKEN = TOKEN;
      const res = enforceLoopbackRequest(
        req("/api/terminal/run", { "x-hermos-instance-token": TOKEN }),
      );
      expect(res).toBeNull();
    });

    it("requires the token on /api/health too (never exempt, never echoed)", () => {
      process.env.HOSTNAME = "127.0.0.1";
      process.env.HERMOS_INSTANCE_TOKEN = TOKEN;
      expect(enforceLoopbackRequest(req("/api/health"))?.status).toBe(401);
      expect(enforceLoopbackRequest(req("/api/healthcheck"))?.status).toBe(401);
      expect(
        enforceLoopbackRequest(req("/api/health", { "x-hermos-instance-token": TOKEN }))
      ).toBeNull();
    });

    it("stays open-loopback when no token is configured (dev/standalone)", () => {
      process.env.HOSTNAME = "127.0.0.1";
      delete process.env.HERMOS_INSTANCE_TOKEN;
      expect(enforceLoopbackRequest(req("/api/terminal/run"))).toBeNull();
    });

    it("accepts the token via query param only on GET/HEAD browser-native endpoints", () => {
      process.env.HOSTNAME = "127.0.0.1";
      process.env.HERMOS_INSTANCE_TOKEN = TOKEN;
      expect(
        enforceLoopbackRequest(req(`/api/events?channels=todos&hermosInstanceToken=${TOKEN}`)),
      ).toBeNull();
      expect(
        enforceLoopbackRequest(req(`/api/workspace/file?raw=true&path=a.png&hermosInstanceToken=${TOKEN}`)),
      ).toBeNull();
      expect(
        enforceLoopbackRequest(req(`/api/attachments/abc?hermosInstanceToken=${TOKEN}`)),
      ).toBeNull();
      // A wrong query token is still rejected.
      expect(enforceLoopbackRequest(req("/api/events?hermosInstanceToken=wrong"))?.status).toBe(401);
      // A foreign `token` query param is not treated as the instance token.
      expect(enforceLoopbackRequest(req(`/api/events?token=${TOKEN}`))?.status).toBe(401);
      // Header still wins / works alongside.
      expect(
        enforceLoopbackRequest(req("/api/events", { "x-hermos-instance-token": TOKEN }))
      ).toBeNull();
      // Regular API routes do NOT accept the token in the URL…
      expect(
        enforceLoopbackRequest(req(`/api/terminal/run?hermosInstanceToken=${TOKEN}`))?.status,
      ).toBe(401);
      expect(enforceLoopbackRequest(req(`/api/health?hermosInstanceToken=${TOKEN}`))?.status).toBe(401);
      // …and non-GET methods never accept it, even on allowlisted paths.
      const postWithQueryToken = new NextRequest(
        `http://127.0.0.1:3000/api/workspace/file?hermosInstanceToken=${TOKEN}`,
        { method: "POST", headers: { host: "127.0.0.1:3000" } },
      );
      expect(enforceLoopbackRequest(postWithQueryToken)?.status).toBe(401);
    });
  });

  describe("2. AES-256-GCM 16-Byte Tag & 12-Byte IV Enforcement", () => {
    it("encrypts and decrypts correctly with standard 16-byte tag and 12-byte IV", () => {
      const secret = "super-secret-mcp-api-key-987654";
      const encrypted = encrypt(secret);
      expect(decrypt(encrypted)).toBe(secret);
    });

    it("rejects truncated authentication tags (e.g. 4-byte/32-bit tag)", () => {
      const iv12 = Buffer.alloc(12).toString("base64");
      const tag4 = Buffer.alloc(4).toString("base64");
      const payload = JSON.stringify({ ct: "c2VjcmV0", iv: iv12, tag: tag4 });

      expect(() => decrypt(payload)).toThrow(/Invalid authentication tag length/);
    });

    it("rejects invalid IV lengths (not 12 bytes)", () => {
      const iv16 = Buffer.alloc(16).toString("base64");
      const tag16 = Buffer.alloc(16).toString("base64");
      const payload = JSON.stringify({ ct: "c2VjcmV0", iv: iv16, tag: tag16 });

      expect(() => decrypt(payload)).toThrow(/Invalid initialization vector length/);
    });
  });

  describe("3. MCP Credentials Masking & Storage Protection", () => {
    it("toMcpServerDTO masks secret values in env and headers", () => {
      const rawEnv = { API_KEY: "sk-proj-super-secret-key-1234", ENV_VAR: "prod-secret-9999" };
      const rawHeaders = { Authorization: "Bearer my-secret-token-5678" };
      const encryptedEnv = encrypt(JSON.stringify(rawEnv));
      const encryptedHeaders = encrypt(JSON.stringify(rawHeaders));

      const dto = toMcpServerDTO({
        id: "server-1",
        name: "Test Server",
        transport: "stdio",
        command: "npx",
        args: JSON.stringify(["-y", "mcp-server"]),
        env: encryptedEnv,
        url: null,
        headers: encryptedHeaders,
        status: "disconnected",
        lastError: null,
        tools: null,
        createdAt: new Date(),
      });

      expect(dto.env).toBeDefined();
      expect(dto.env?.API_KEY).toBe("••••1234");
      expect(dto.env?.ENV_VAR).toBe("••••9999");
      expect(dto.headers?.Authorization).toBe("••••5678");
      expect(JSON.stringify(dto)).not.toContain("sk-proj-super-secret-key-1234");
      expect(JSON.stringify(dto)).not.toContain("my-secret-token-5678");
    });

    it("tryDecryptJson transparently handles encrypted JSON and legacy plaintext JSON", () => {
      const data = { token: "secret-token-1234" };
      const encrypted = encrypt(JSON.stringify(data));
      const plaintext = JSON.stringify(data);

      expect(tryDecryptJson(encrypted)).toEqual(data);
      expect(tryDecryptJson(plaintext)).toEqual(data);
      expect(tryDecryptJson(null)).toBeUndefined();
      expect(tryDecryptJson("")).toBeUndefined();
    });

    it("maskKey and maskRecord properly redact secrets", () => {
      expect(maskKey("12345678")).toBe("••••5678");
      expect(maskKey("abc")).toBe("••••");
      expect(maskRecord({ a: "secret-val-1", b: "secret-val-2" })).toEqual({
        a: "••••al-1",
        b: "••••al-2",
      });
    });
  });

  describe("4. Default Agent Permissions & Plugin Permissions", () => {
    it("defaults web.fetch to 'ask' to prevent silent prompt-injection data exfiltration", () => {
      const fetchRule = DEFAULT_PERMISSIONS.rules.find((r) => r.action === "web.fetch");
      expect(fetchRule?.mode).toBe("ask");
    });

    it("does not auto-allow web.fetch under autoAllowReadonly", () => {
      const result = evaluatePermission(DEFAULT_PERMISSIONS, "web.fetch");
      expect(result).toBe("ask");
    });

    it("maps plugin_call to command.run permission action", () => {
      expect(actionForTool("plugin_call")).toBe("command.run");
    });
  });

  describe("5. SSRF Loopback Port Policy", () => {
    it("allows standard local AI and loopback dev ports on loopback", async () => {
      expect(await checkUrlHost("http://127.0.0.1:11434/api/generate")).toBeNull();
      expect(await checkUrlHost("http://localhost:1234/v1/models")).toBeNull();
      expect(await checkUrlHost("http://127.0.0.1:8080/completion")).toBeNull();
      expect(await checkUrlHost("http://localhost:8000/v1/chat/completions")).toBeNull();
      expect(await checkUrlHost("http://127.0.0.1:7860/v1")).toBeNull();
      expect(await checkUrlHost("http://127.0.0.1:8081/v1")).toBeNull();
      expect(await checkUrlHost("http://127.0.0.1:8888/v1")).toBeNull();
      expect(await checkUrlHost("http://127.0.0.1:9000/")).toBeNull();
    });

    it("allows all loopback service ports, blocks metadata IPs, and own listening port", async () => {
      expect(await checkUrlHost("http://127.0.0.1:6379/")).toBeNull();
      expect(await checkUrlHost("http://127.0.0.1:22/")).toBeNull();
      expect(await checkUrlHost("http://localhost:5432/")).toBeNull();
      expect(await checkUrlHost("http://127.0.0.1:2375/")).toBeNull();
      expect(await checkUrlHost("http://127.0.0.1:3306/")).toBeNull();
      expect(await checkUrlHost("http://169.254.169.254/latest/meta-data/")).toMatch(/not allowed/);

      const prevPort = process.env.PORT;
      process.env.PORT = "3001";
      try {
        expect(await checkUrlHost("http://127.0.0.1:3001/api/providers")).toMatch(/blocked/);
      } finally {
        if (prevPort === undefined) delete process.env.PORT;
        else process.env.PORT = prevPort;
      }
    });
  });
});
