import { describe, expect, it } from "vitest";
import {
  createGitHubClient,
  describeCredentialFailure,
  isUnsetPipelineVariable,
} from "../../scripts/lib/github-release-client.mjs";

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeClient(fetchImpl, overrides = {}) {
  return createGitHubClient({
    token: "test-token",
    fetchImpl,
    sleep: async () => {},
    log: () => {},
    attempts: 3,
    baseDelayMs: 1,
    maxDelayMs: 10,
    ...overrides,
  });
}

describe("GitHub release client diagnostics", () => {
  it("detects unexpanded Azure pipeline variable placeholders", () => {
    expect(isUnsetPipelineVariable("$(GITHUB_TOKEN)")).toBe(true);
    expect(isUnsetPipelineVariable("  $(GITHUB_TOKEN)  ")).toBe(true);
    expect(isUnsetPipelineVariable("ghp_realToken123")).toBe(false);
    expect(isUnsetPipelineVariable(undefined)).toBe(false);
  });

  it("names GITHUB_TOKEN and the failure mode for credential errors", () => {
    expect(describeCredentialFailure(401, new Headers(), "Bad credentials")).toContain(
      "GITHUB_TOKEN is invalid or has expired",
    );
    expect(
      describeCredentialFailure(
        403,
        new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "4102444800" }),
        "API rate limit exceeded",
      ),
    ).toContain("GITHUB_TOKEN rate limit exhausted");
    expect(describeCredentialFailure(403, new Headers(), "Resource not accessible")).toContain(
      "Contents: Read and write",
    );
    expect(describeCredentialFailure(500, new Headers(), "boom")).toBeNull();
  });
});

describe("GitHub release client preflight", () => {
  it("rejects tokens without push permission and names the credential", async () => {
    const client = makeClient(async (url) => {
      if (String(url).endsWith("/user")) {
        return jsonResponse({ login: "ci-bot" });
      }
      return jsonResponse({ permissions: { push: false, pull: true } });
    });

    await expect(client.preflight("WFekik/HermOS-IDE")).rejects.toThrow(
      /GITHUB_TOKEN \(ci-bot\) has no write access/,
    );
  });

  it("accepts fine-grained tokens without classic scope headers", async () => {
    const client = makeClient(async (url) => {
      if (String(url).endsWith("/user")) {
        return jsonResponse({ login: "ci-bot" });
      }
      return jsonResponse({ permissions: { push: true, pull: true } });
    });

    const info = await client.preflight("WFekik/HermOS-IDE");
    expect(info.login).toBe("ci-bot");
    expect(info.repo).toBe("WFekik/HermOS-IDE");
  });
});

describe("GitHub release client release creation", () => {
  it("resolves a concurrent release creation race through 422 already_exists", async () => {
    const calls = [];
    const client = makeClient(async (url, init = {}) => {
      const path = new URL(url).pathname;
      calls.push(`${init.method || "GET"} ${path}`);
      if (path.endsWith("/releases/tags/v1.0.0")) {
        const getCount = calls.filter((c) => c === "GET /repos/o/r/releases/tags/v1.0.0").length;
        return getCount === 1
          ? jsonResponse({ message: "Not Found" }, { status: 404 })
          : jsonResponse({ id: 77, tag_name: "v1.0.0", assets: [] });
      }
      if (path.endsWith("/releases") && init.method === "POST") {
        return jsonResponse({ message: "already_exists" }, { status: 422 });
      }
      return jsonResponse({}, { status: 500 });
    });

    const result = await client.ensureRelease("o/r", {
      tag: "v1.0.0",
      name: "HermOS IDE v1.0.0",
      body: "notes",
    });
    expect(result.created).toBe(false);
    expect(result.release.id).toBe(77);
    expect(calls).toEqual([
      "GET /repos/o/r/releases/tags/v1.0.0",
      "POST /repos/o/r/releases",
      "GET /repos/o/r/releases/tags/v1.0.0",
    ]);
  });
});

describe("GitHub release client asset uploads", () => {
  it("deletes stale assets and replaces a concurrently uploaded asset before succeeding", async () => {
    let releaseFetches = 0;
    let uploads = 0;
    const deleted = [];
    const client = makeClient(async (url, init = {}) => {
      const parsed = new URL(url);
      const method = init.method || "GET";
      if (method === "GET" && parsed.pathname === "/repos/o/r/releases/1") {
        releaseFetches += 1;
        const id = releaseFetches === 1 ? 10 : 11;
        return jsonResponse({ id: 1, assets: [{ id, name: "a.zip" }] });
      }
      if (method === "DELETE" && parsed.pathname.startsWith("/repos/o/r/releases/assets/")) {
        deleted.push(parsed.pathname.split("/").pop());
        return new Response(null, { status: 204 });
      }
      if (method === "POST" && parsed.hostname === "uploads.github.com") {
        uploads += 1;
        return uploads === 1
          ? jsonResponse({ message: "already_exists" }, { status: 422 })
          : jsonResponse({ id: 12, name: "a.zip" }, { status: 201 });
      }
      return jsonResponse({}, { status: 500 });
    });

    await client.uploadAsset("o/r", 1, "a.zip", Buffer.from("data"), "application/octet-stream");
    expect(deleted).toEqual(["10", "11"]);
    expect(uploads).toBe(2);
  });

  it("retries transient 5xx responses and succeeds", async () => {
    let calls = 0;
    const delays = [];
    const client = makeClient(
      async () => {
        calls += 1;
        return calls === 1 ? jsonResponse({ message: "oops" }, { status: 503 }) : jsonResponse({ ok: true });
      },
      { sleep: async (ms) => delays.push(ms) },
    );

    const res = await client.request("GET", "/rate_limit");
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(calls).toBe(2);
    expect(delays).toEqual([1]);
  });

  it("fails fast with actionable diagnostics on 401", async () => {
    let calls = 0;
    const client = makeClient(async () => {
      calls += 1;
      return jsonResponse({ message: "Bad credentials" }, { status: 401 });
    });

    await expect(client.request("GET", "/user")).rejects.toThrow(/GITHUB_TOKEN is invalid or has expired/);
    expect(calls).toBe(1);
  });

  it("fetches assets with auth and octet-stream accept headers", async () => {
    const seen = [];
    const client = makeClient(async (url, init = {}) => {
      seen.push({ url: String(url), headers: init.headers });
      return new Response("signature", { status: 200 });
    });

    const text = await client.fetchAsset("https://api.github.com/repos/o/r/releases/assets/5");
    expect(text).toBe("signature");
    expect(seen[0].headers.Authorization).toBe("Bearer test-token");
    expect(seen[0].headers.Accept).toBe("application/octet-stream");
  });
});
