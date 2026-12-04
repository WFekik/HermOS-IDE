import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { tempRoot, upsertMock, findManyMock, fetchWithSsrfMock } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeFs = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeOs = require("node:os") as typeof import("node:os");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodePath = require("node:path") as typeof import("node:path");
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "hermos-skills-test-"));
  return {
    tempRoot: root,
    upsertMock: vi.fn(),
    findManyMock: vi.fn(),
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
      findMany: findManyMock,
    },
  },
}));

vi.mock("@/lib/ai/ssrf-fetch", () => ({
  fetchWithSsrf: fetchWithSsrfMock,
}));

vi.mock("@/app/api/_lib/helpers", () => ({
  getSystemUserId: vi.fn(async () => "system-user"),
}));

import {
  parseSkillMarkdown,
  scanWorkspaceSkills,
  importSkillFromMarkdown,
  importSkillFromZip,
  importSkillFiles,
  importSkillFromUrl,
  loadSkillInstructions,
} from "./loader";

describe("skills/loader", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    upsertMock.mockImplementation(async ({ create }: { create: Record<string, unknown> }) => ({
      id: `skill-${create.name}`,
      createdAt: new Date(),
      ...create,
    }));
  });

  afterEach(() => {
    for (const entry of fs.readdirSync(tempRoot)) {
      fs.rmSync(path.join(tempRoot, entry), { recursive: true, force: true });
    }
  });

  it("parses agentskills.io SKILL.md YAML frontmatter, allowed-tools, and markdown body", () => {
    const parsed = parseSkillMarkdown(
      [
        "---",
        "name: Code Review",
        "description: Strict PR review checklist",
        "version: 2.1.0",
        "allowed-tools: read_file search_files git_diff",
        "---",
        "",
        "# Review Checklist",
        "Check security boundaries first.",
      ].join("\n"),
    );

    expect(parsed.name).toBe("code-review");
    expect(parsed.description).toBe("Strict PR review checklist");
    expect(parsed.version).toBe("2.1.0");
    expect(parsed.allowedTools).toEqual(["read_file", "search_files", "git_diff"]);
    expect(parsed.instructions).toContain("# Review Checklist");
  });

  it("scans workspace .agents/skills and .hermos/skills safely", () => {
    const wsDir = path.join(tempRoot, "workspace");
    const skillDir = path.join(wsDir, ".agents", "skills", "typescript-audit");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: typescript-audit\ndescription: TS strict checks\n---\nAlways check strict mode.",
    );

    const hiddenDir = path.join(wsDir, ".agents", "skills", "__internal");
    fs.mkdirSync(hiddenDir, { recursive: true });
    fs.writeFileSync(path.join(hiddenDir, "SKILL.md"), "# hidden");

    const found = scanWorkspaceSkills(wsDir);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      name: "typescript-audit",
      description: "TS strict checks",
      scope: "workspace",
    });
  });

  it("imports markdown SKILL.md to user storage + DB and loads instructions", async () => {
    const md = "---\nname: api-design\ndescription: REST API conventions\n---\nUse OpenAPI 3.1.";
    const res = await importSkillFromMarkdown("user-1", md);

    expect(res.parsed.name).toBe("api-design");
    expect(fs.existsSync(path.join(res.targetDir, "SKILL.md"))).toBe(true);
    expect(upsertMock).toHaveBeenCalledTimes(1);

    const savedManifest = JSON.parse(upsertMock.mock.calls[0][0].create.manifest);
    findManyMock.mockResolvedValueOnce([
      {
        id: "skill-api-design",
        userId: "user-1",
        name: "api-design",
        description: "REST API conventions",
        type: "skill",
        enabled: true,
        manifest: JSON.stringify(savedManifest),
      },
    ]);

    const loaded = await loadSkillInstructions("user-1", "api-design");
    expect(loaded?.instructions).toBe("Use OpenAPI 3.1.");
    expect(loaded?.scope).toBe("db");
  });

  it("rejects zip-slip entries and extracts clean SKILL.md zip bundles", async () => {
    const evilZip = new AdmZip();
    evilZip.addFile("evil.txt", Buffer.from("pwned"));
    evilZip.getEntries()[0].entryName = "../../evil.txt";
    await expect(
      importSkillFromZip("user-1", evilZip.toBuffer()),
    ).rejects.toThrow(/Unsafe ZIP entry path/);

    const goodZip = new AdmZip();
    goodZip.addFile(
      "my-skill/SKILL.md",
      Buffer.from("---\nname: bundled-skill\ndescription: Extracted from zip\n---\nHello bundle"),
    );
    goodZip.addFile("my-skill/references/guide.md", Buffer.from("# Ref"));

    const res = await importSkillFromZip("user-1", goodZip.toBuffer());
    expect(res.parsed.name).toBe("bundled-skill");
    expect(fs.existsSync(path.join(res.targetDir, "references", "guide.md"))).toBe(true);
  });

  it("rejects oversized declared ZIP entries and preserves installed files when re-import fails", async () => {
    const bigZip = new AdmZip();
    bigZip.addFile("SKILL.md", Buffer.alloc(1024 * 1024 + 1));
    await expect(importSkillFromZip("user-1", bigZip.toBuffer())).rejects.toThrow(/exceeds 1MB limit/);

    await importSkillFromMarkdown("user-1", "---\nname: keep-me\ndescription: original\n---\nbody");
    const skillDir = path.join(tempRoot, "skills", "user-1", "keep-me");
    const original = fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf8");

    const files = [
      { path: "SKILL.md", content: "---\nname: keep-me\ndescription: replaced\n---\nnew" },
      ...Array.from({ length: 101 }, (_, i) => ({ path: `f${i}.md`, content: "x" })),
    ];
    await expect(importSkillFiles("user-1", files)).rejects.toThrow(/must contain 1-100 files/);
    expect(fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf8")).toBe(original);
  });

  it("resolves GitHub blob/repo URLs and imports SKILL.md via fetchWithSsrf", async () => {
    fetchWithSsrfMock.mockResolvedValueOnce(
      new Response(
        "---\nname: nextjs-best-practices\ndescription: App router rules\n---\nUse server components.",
        { status: 200, headers: { "content-type": "text/markdown" } },
      ),
    );

    const res = await importSkillFromUrl(
      "user-1",
      "https://github.com/vercel-labs/agent-skills/blob/main/skills/nextjs/SKILL.md",
    );

    expect(fetchWithSsrfMock).toHaveBeenCalledWith(
      "https://raw.githubusercontent.com/vercel-labs/agent-skills/main/skills/nextjs/SKILL.md",
      expect.any(Object),
    );
    expect(res.parsed.name).toBe("nextjs-best-practices");
  });

  it("loads bundled offline built-in office-documents skill with zero DB or network dependency", async () => {
    findManyMock.mockResolvedValueOnce([]);
    const loaded = await loadSkillInstructions("user-1", "office-documents", null);
    expect(loaded).not.toBeNull();
    expect(loaded?.name).toBe("office-documents");
    expect(loaded?.scope).toBe("builtin");
    expect(loaded?.allowedTools).toEqual(
      expect.arrayContaining(["office_inspect", "office_edit_docx", "office_edit_xlsx", "office_edit_pptx"]),
    );
    expect(loaded?.instructions).toContain("office_inspect");
    expect(loaded?.instructions).toContain("copy_from");
  });
});
