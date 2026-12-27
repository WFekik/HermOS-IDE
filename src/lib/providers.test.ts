import { describe, it, expect } from "vitest";
import { getProvider, isLocalEndpointUrl, isLocalProvider } from "./ai/providers";

describe("Dynamic Custom Provider Resolution", () => {
  it("resolves built-in provider openrouter", () => {
    const p = getProvider("openrouter");
    expect(p).toBeDefined();
    expect(p?.name).toBe("OpenRouter");
  });

  it("resolves dynamic custom provider custom:Ollama", () => {
    const p = getProvider("custom:Ollama");
    expect(p).toBeDefined();
    expect(p?.name).toBe("Ollama");
    expect(p?.supportsNativeFunctionCalling).toBe(true);
  });

  it("resolves dynamic custom provider custom:vLLM-GPU", () => {
    const p = getProvider("custom:vLLM-GPU");
    expect(p).toBeDefined();
    expect(p?.name).toBe("vLLM-GPU");
    expect(p?.requiresKey).toBe(true);
  });

  it("detects local/loopback endpoints and local providers accurately", () => {
    expect(isLocalEndpointUrl("http://localhost:11434/v1")).toBe(true);
    expect(isLocalEndpointUrl("http://127.0.0.1:1234/v1")).toBe(true);
    expect(isLocalEndpointUrl("http://[::1]:8080/v1")).toBe(true);
    expect(isLocalEndpointUrl("http://my-box.local:8000/v1")).toBe(true);
    expect(isLocalEndpointUrl("https://api.openai.com/v1")).toBe(false);
    expect(isLocalEndpointUrl("not-a-url")).toBe(false);
    expect(isLocalEndpointUrl("")).toBe(false);

    expect(isLocalProvider("ollama")).toBe(true);
    expect(isLocalProvider("lmstudio")).toBe(true);
    expect(isLocalProvider("kilo")).toBe(false);
    expect(isLocalProvider("ollama", "https://remote-ollama.example.com/v1")).toBe(false);
    expect(isLocalProvider("custom:vLLM", "http://127.0.0.1:8000/v1")).toBe(true);
    expect(isLocalProvider("openai", "https://api.openai.com/v1")).toBe(false);
  });
});
