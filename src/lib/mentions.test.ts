import { describe, it, expect } from "vitest";
import { parseCommands, parseMentions } from "./mentions";

describe("Multi-word Quoted Mentions Parser", () => {
  it("parses single-word unquoted agent mention", () => {
    const mentions = parseMentions("Hello @agent:Doc how are you?");
    expect(mentions).toHaveLength(1);
    expect(mentions[0].type).toBe("agent");
    expect(mentions[0].id).toBe("Doc");
  });

  it("parses double-quoted multi-word agent mention", () => {
    const mentions = parseMentions('Switching to @agent:"Doc Writer" persona');
    expect(mentions).toHaveLength(1);
    expect(mentions[0].type).toBe("agent");
    expect(mentions[0].id).toBe("Doc Writer");
  });

  it("parses single-quoted multi-word agent mention", () => {
    const mentions = parseMentions("Ask @agent:'Code Architect' for architecture review");
    expect(mentions).toHaveLength(1);
    expect(mentions[0].type).toBe("agent");
    expect(mentions[0].id).toBe("Code Architect");
  });

  it("keeps matching a double-quoted mention while the closing quote is being typed", () => {
    const mentions = parseMentions('Switch to @agent:"Doc Writ');
    expect(mentions).toHaveLength(1);
    expect(mentions[0].type).toBe("agent");
    expect(mentions[0].id).toBe("Doc Writ");
  });

  it("keeps matching a single-quoted mention while the closing quote is being typed", () => {
    const mentions = parseMentions("Ask @agent:'Code Arch");
    expect(mentions).toHaveLength(1);
    expect(mentions[0].id).toBe("Code Arch");
  });

  it("returns empty id (no mention) for a bare open quote", () => {
    const mentions = parseMentions('Switch to @agent:"');
    expect(mentions).toHaveLength(0);
  });

  it("normalizes mention type case and dedupes repeated mentions", () => {
    const mentions = parseMentions(
      '@File:src/a.ts and @file:src/a.ts again, plus @SKILL:"API Design"',
    );
    expect(mentions).toHaveLength(2);
    expect(mentions[0]).toMatchObject({ type: "file", id: "src/a.ts" });
    expect(mentions[1]).toMatchObject({ type: "skill", id: "API Design" });
  });
});

describe("Slash command parser", () => {
  it("parses canonical commands case-insensitively", () => {
    expect(parseCommands("/Clear")).toMatchObject({ command: "clear", args: "" });
    expect(parseCommands("  /agent  coder ")).toMatchObject({ command: "agent", args: "coder" });
  });

  it("resolves aliases and unambiguous prefixes", () => {
    expect(parseCommands("/new")).toMatchObject({ command: "clear" });
    expect(parseCommands("/compress")).toMatchObject({ command: "compact" });
    expect(parseCommands("/comp")).toMatchObject({ command: "compact" });
    expect(parseCommands("/h")).toMatchObject({ command: "help" });
  });

  it("leaves ambiguous or unknown slashes as plain text", () => {
    expect(parseCommands("/c")).toBeNull();
    expect(parseCommands("/m")).toBeNull();
    expect(parseCommands("/boost Fix the UI")).toBeNull();
    expect(parseCommands("/usr/local/bin")).toBeNull();
  });

  it("parses new real slash commands and standalone context mentions", () => {
    expect(parseCommands("/git")).toMatchObject({ command: "git", args: "" });
    expect(parseCommands("/status")).toMatchObject({ command: "git", args: "" });
    expect(parseCommands("/mode architect")).toMatchObject({ command: "mode", args: "architect" });
    expect(parseCommands("/files src/lib")).toMatchObject({ command: "files", args: "src/lib" });
    expect(parseCommands("/ls")).toMatchObject({ command: "files", args: "" });
    expect(parseCommands("/ctx")).toMatchObject({ command: "context", args: "" });

    const ctxMentions = parseMentions("Check @git and @terminal plus @rule before editing");
    expect(ctxMentions.map((m) => m.type)).toEqual(["git", "terminal", "rule"]);
    expect(parseMentions("email me at user@github.com")).toHaveLength(0);
  });
});
