import { describe, it, expect } from "vitest";
import {
  normalizePrismLanguage,
  REGISTERED_LANGUAGES,
  tokenizePrismLines,
} from "@/lib/prism";

/**
 * Pins the PrismLight allowlist: every language the IDE claims to highlight
 * must normalize to itself (i.e. be registered). Add the import + entry in
 * src/lib/prism.ts when extending coverage — this test fails otherwise.
 */
describe("prism language coverage", () => {
  it("registers the IDE's working languages", () => {
    const required = [
      "typescript", "tsx", "javascript", "jsx", "bash", "json", "markdown",
      "python", "yaml", "css", "rust", "go", "java", "c", "cpp", "csharp",
      "php", "ruby", "swift", "kotlin", "toml", "docker", "sql", "powershell",
      "ini", "lua",
    ];
    for (const lang of required) {
      expect(REGISTERED_LANGUAGES as readonly string[]).toContain(lang);
      expect(normalizePrismLanguage(lang)).toBe(lang);
    }
  });

  it("resolves common aliases", () => {
    expect(normalizePrismLanguage("ts")).toBe("typescript");
    expect(normalizePrismLanguage("py")).toBe("text"); // no py alias by design
    expect(normalizePrismLanguage("yml")).toBe("yaml");
    expect(normalizePrismLanguage("sh")).toBe("bash");
    expect(normalizePrismLanguage("h")).toBe("c");
    expect(normalizePrismLanguage("hpp")).toBe("cpp");
    expect(normalizePrismLanguage("ps1")).toBe("powershell");
    expect(normalizePrismLanguage("dockerfile")).toBe("docker");
  });

  it("falls back to text for unknown languages (never crashes)", () => {
    expect(normalizePrismLanguage("brainfuck-xyz")).toBe("text");
    expect(normalizePrismLanguage(undefined)).toBe("text");
    expect(normalizePrismLanguage("")).toBe("text");
  });
});

describe("tokenizePrismLines", () => {
  it("splits code into lines with theme-colored token runs", () => {
    const lines = tokenizePrismLines("const a = 1;\n// note", "typescript", true);
    expect(lines).toHaveLength(2);
    expect(lines[0].map((t) => t.text).join("")).toBe("const a = 1;");
    expect(
      lines[0].some((t) => t.text === "const" && t.color === "hsl(286, 60%, 67%)"),
    ).toBe(true);
    expect(
      lines[1].some((t) => t.text.includes("// note") && t.color === "hsl(220, 10%, 40%)"),
    ).toBe(true);
  });

  it("uses the light theme palette when requested", () => {
    const lines = tokenizePrismLines("const a = 1;", "typescript", false);
    expect(
      lines[0].some((t) => t.text === "const" && t.color === "hsl(301, 63%, 40%)"),
    ).toBe(true);
  });

  it("keeps multiline token colors across line breaks and preserves empty lines", () => {
    const lines = tokenizePrismLines("/* alpha\nbeta */\n\nconst x = 1;", "typescript", true);
    expect(lines).toHaveLength(4);
    expect(lines[0].some((t) => t.text.includes("/* alpha") && t.color)).toBe(true);
    expect(lines[1].some((t) => t.text.includes("beta */") && t.color === "hsl(220, 10%, 40%)")).toBe(true);
    expect(lines[2]).toEqual([]);
    expect(lines[3].map((t) => t.text).join("")).toBe("const x = 1;");
  });

  it("returns plain runs for text, empty code, and unregistered languages", () => {
    expect(tokenizePrismLines("plain\n", "text", true)).toEqual([
      [{ text: "plain" }],
      [],
    ]);
    expect(tokenizePrismLines("", "typescript", true)).toEqual([[]]);
    expect(tokenizePrismLines("const x = 1;", "not-a-language", true)).toEqual([
      [{ text: "const x = 1;" }],
    ]);
  });
});
