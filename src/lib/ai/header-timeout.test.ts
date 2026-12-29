import { describe, it, expect, vi, afterEach } from "vitest";
import { fetchWithHeaderTimeout } from "./executor";
import { StreamingDeltaSanitizer } from "./executor/streaming";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("fetchWithHeaderTimeout", () => {
  it("resolves immediately when the provider answers before the deadline", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok", { status: 200 }));
    const resp = await fetchWithHeaderTimeout("http://127.0.0.1:11434/v1/models", { method: "GET" }, 500);
    expect(resp.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("aborts and throws an actionable headers timeout when the provider hangs", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    );

    await expect(
      fetchWithHeaderTimeout(
        "http://127.0.0.1:11434/v1/chat/completions",
        { method: "POST" },
        40,
        undefined,
        "NVIDIA NIM (kimi-k3_1-pro)",
      ),
    ).rejects.toThrow(/Provider headers timeout: no response for NVIDIA NIM \(kimi-k3_1-pro\)/);
  });

  it("propagates an outer abort signal as Aborted", async () => {
    const outer = new AbortController();
    outer.abort();
    await expect(
      fetchWithHeaderTimeout("http://127.0.0.1:11434/v1/chat/completions", { method: "POST" }, 500, outer.signal),
    ).rejects.toThrow("Aborted");
  });
});

describe("StreamingDeltaSanitizer", () => {
  it("passes single-line chunks straight through and suppresses consecutive duplicate lines", () => {
    const sanitizer = new StreamingDeltaSanitizer();
    expect(sanitizer.push("hello world")).toBe("hello world");
    expect(sanitizer.push("line A\nline A\nline B\nline B\n")).toBe("line A\nline B\n");
    expect(sanitizer.push("tail")).toBe("tail");
    expect(sanitizer.flush()).toBe("");
  });

  it("still strips think blocks across chunk boundaries", () => {
    const sanitizer = new StreamingDeltaSanitizer();
    const out = sanitizer.push("before <thi") + sanitizer.push("nk>secret</think> after") + sanitizer.flush();
    expect(out).toBe("before  after");
  });
});
