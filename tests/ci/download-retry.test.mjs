import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_ATTEMPTS,
  backoffDelayMs,
  classifyExecError,
  downloadWithCurlRetry,
  fetchWithRetry,
  isRetryableCurlExitCode,
  isRetryableHttpStatus,
  withRetry,
  withRetrySync,
} from "../../scripts/lib/download-retry.mjs";

const rootDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

/** Build an error shaped like the one `execFileSync` throws for a curl exit code. */
function curlError(status) {
  const error = new Error(`Command failed: curl ...`);
  error.status = status;
  return error;
}

describe("download retry classification", () => {
  it("treats transient curl exit codes as retryable", () => {
    // 6 = could not resolve host (the failure that broke the macOS job).
    expect(isRetryableCurlExitCode(6)).toBe(true);
    for (const code of [7, 18, 28, 35, 52, 56]) {
      expect(isRetryableCurlExitCode(code)).toBe(true);
    }
  });

  it("treats deterministic curl exit codes as fatal", () => {
    // 22 = HTTP error (404 etc.), 2 = failed init, 3 = URL malformed.
    for (const code of [2, 3, 22, 60]) {
      expect(isRetryableCurlExitCode(code)).toBe(false);
    }
  });

  it("classifies exec errors by their curl exit status", () => {
    expect(classifyExecError(curlError(6))).toBe("retryable");
    expect(classifyExecError(curlError(22))).toBe("fatal");
    expect(classifyExecError({ code: "ENOENT" })).toBe("fatal");
    expect(classifyExecError(new Error("boom"))).toBe("fatal");
  });

  it("classifies HTTP statuses, retrying only transient server conditions", () => {
    for (const status of [408, 425, 429, 500, 502, 503, 504]) {
      expect(isRetryableHttpStatus(status)).toBe(true);
    }
    for (const status of [400, 401, 403, 404, 410]) {
      expect(isRetryableHttpStatus(status)).toBe(false);
    }
  });
});

describe("backoff", () => {
  it("grows exponentially and is capped", () => {
    expect(backoffDelayMs(1, 100, 10_000)).toBe(100);
    expect(backoffDelayMs(2, 100, 10_000)).toBe(200);
    expect(backoffDelayMs(3, 100, 10_000)).toBe(400);
    expect(backoffDelayMs(10, 100, 1_000)).toBe(1_000);
  });
});

describe("withRetrySync", () => {
  it("retries a transient failure and returns the eventual success", () => {
    const delays = [];
    let calls = 0;

    const result = withRetrySync(
      () => {
        calls += 1;
        if (calls < 3) throw curlError(6);
        return "ok";
      },
      {
        attempts: 5,
        baseDelayMs: 10,
        shouldRetry: (error) => classifyExecError(error) === "retryable",
        sleepFn: (ms) => delays.push(ms),
      },
    );

    expect(result).toBe("ok");
    expect(calls).toBe(3);
    expect(delays).toEqual([10, 20]);
  });

  it("does not retry a deterministic failure", () => {
    let calls = 0;

    expect(() =>
      withRetrySync(
        () => {
          calls += 1;
          throw curlError(22);
        },
        {
          attempts: 5,
          baseDelayMs: 1,
          shouldRetry: (error) => classifyExecError(error) === "retryable",
          sleepFn: () => {},
        },
      ),
    ).toThrow(/Command failed/);

    expect(calls).toBe(1);
  });

  it("rethrows the last error after exhausting the attempt budget", () => {
    let calls = 0;

    expect(() =>
      withRetrySync(
        () => {
          calls += 1;
          throw curlError(6);
        },
        {
          attempts: 3,
          baseDelayMs: 1,
          shouldRetry: () => true,
          sleepFn: () => {},
        },
      ),
    ).toThrow(/Command failed/);

    expect(calls).toBe(3);
  });
});

describe("withRetry", () => {
  it("retries a transient failure and returns the eventual success", async () => {
    let calls = 0;

    const result = await withRetry(
      async () => {
        calls += 1;
        if (calls < 2) {
          const error = new Error("transient");
          error.transient = true;
          throw error;
        }
        return "ok";
      },
      {
        attempts: 3,
        baseDelayMs: 1,
        shouldRetry: (error) => error.transient === true,
        sleepFn: async () => {},
      },
    );

    expect(result).toBe("ok");
    expect(calls).toBe(2);
  });
});

describe("downloadWithCurlRetry", () => {
  it("retries a DNS failure and passes the URL as a separate argv entry", () => {
    const invocations = [];
    let calls = 0;

    const destination = downloadWithCurlRetry(
      "https://nodejs.org/dist/v22.23.2/node.tar.gz",
      "/tmp/node.tar.gz",
      {
        attempts: 4,
        baseDelayMs: 1,
        log: () => {},
        execFile: (command, args) => {
          expect(command).toBe("curl");
          invocations.push(args);
          calls += 1;
          if (calls < 3) throw curlError(6);
        },
        sleepFn: () => {},
      },
    );

    expect(destination).toBe("/tmp/node.tar.gz");
    expect(calls).toBe(3);
    for (const args of invocations) {
      expect(args).toContain("https://nodejs.org/dist/v22.23.2/node.tar.gz");
      expect(args).toContain("/tmp/node.tar.gz");
    }
  });

  it("fails fast on a non-retryable curl error", () => {
    let calls = 0;

    expect(() =>
      downloadWithCurlRetry("https://nodejs.org/dist/missing.tar.gz", "/tmp/missing.tar.gz", {
        attempts: 4,
        baseDelayMs: 1,
        log: () => {},
        execFile: () => {
          calls += 1;
          throw curlError(22);
        },
        sleepFn: () => {},
      }),
    ).toThrow(/Command failed/);

    expect(calls).toBe(1);
  });
});

describe("fetchWithRetry", () => {
  it("retries a network-level failure", async () => {
    let calls = 0;

    const response = await fetchWithRetry("https://binaries.prisma.sh/engine.gz", {
      attempts: 4,
      baseDelayMs: 1,
      log: () => {},
      sleepFn: async () => {},
      fetchImpl: async () => {
        calls += 1;
        if (calls < 3) throw new Error("getaddrinfo ENOTFOUND");
        return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0) };
      },
    });

    expect(response.status).toBe(200);
    expect(calls).toBe(3);
  });

  it("retries a retryable HTTP status", async () => {
    let calls = 0;

    const response = await fetchWithRetry("https://binaries.prisma.sh/engine.gz", {
      attempts: 4,
      baseDelayMs: 1,
      log: () => {},
      sleepFn: async () => {},
      fetchImpl: async () => {
        calls += 1;
        if (calls < 2) {
          return { ok: false, status: 503, statusText: "Service Unavailable" };
        }
        return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0) };
      },
    });

    expect(response.status).toBe(200);
    expect(calls).toBe(2);
  });

  it("fails fast on a missing artifact (404)", async () => {
    let calls = 0;

    await expect(
      fetchWithRetry("https://binaries.prisma.sh/missing.gz", {
        attempts: 4,
        baseDelayMs: 1,
        log: () => {},
        sleepFn: async () => {},
        fetchImpl: async () => {
          calls += 1;
          return { ok: false, status: 404, statusText: "Not Found" };
        },
      }),
    ).rejects.toThrow(/HTTP 404/);

    expect(calls).toBe(1);
  });
});

describe("release scripts use the retry helper", () => {
  const sidecarScript = fs.readFileSync(
    path.join(rootDir, "scripts", "provision-node-sidecar.mjs"),
    "utf-8",
  );
  const prismaScript = fs.readFileSync(
    path.join(rootDir, "scripts", "ensure-extra-prisma-engines.mjs"),
    "utf-8",
  );

  it("sidecar provisioning retries the Node distribution download", () => {
    expect(sidecarScript).toContain('from "./lib/download-retry.mjs"');
    expect(sidecarScript).toContain("downloadWithCurlRetry(url, tarball");
    // The checksum listing fetch must be retried too — it hits the same host.
    expect(sidecarScript).toContain("withRetrySync(");
    // No bare, unretried curl download may remain for the pinned artifacts.
    expect(sidecarScript).not.toMatch(/execFileSync\("curl", \["-fsSL", "-o"/);
  });

  it("prisma engine provisioning retries its download", () => {
    expect(prismaScript).toContain('from "./lib/download-retry.mjs"');
    expect(prismaScript).toContain("fetchWithRetry(url");
    expect(prismaScript).not.toMatch(/await fetch\(url\)/);
  });

  it("uses a bounded retry budget", () => {
    expect(DEFAULT_ATTEMPTS).toBeGreaterThanOrEqual(3);
    expect(DEFAULT_ATTEMPTS).toBeLessThanOrEqual(10);
  });
});
