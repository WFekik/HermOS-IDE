import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { NextRequest } from "next/server";

const STATE = vi.hoisted(() => ({
  wsRoot: "",
}));

vi.mock("@/lib/session", () => ({
  requireUser: async () => ({ id: "lsp-user", email: "lsp@hermos.local" }),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: async () => null,
}));

vi.mock("@/lib/workspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/workspace")>();
  return {
    ...actual,
    getActiveWorkspace: async () => ({ name: "lsp-ws", rootDir: STATE.wsRoot }),
    ensureDefaultWorkspace: async () => ({ name: "lsp-ws", rootDir: STATE.wsRoot }),
  };
});

import { GET as diagGet, POST as diagPost } from "./diagnostics/route";
import { POST as hoverPost } from "./hover/route";
import { POST as defPost } from "./definition/route";
import { POST as refsPost } from "./references/route";
import { POST as compPost } from "./completions/route";
import { GET as statusGet } from "./status/route";
import { disposeTsService } from "@/lib/lsp/ts-service";

describe("/api/lsp/* route handlers", () => {
  beforeAll(async () => {
    STATE.wsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-lsp-api-"));
    await fs.writeFile(
      path.join(STATE.wsRoot, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }),
      "utf8",
    );
    await fs.writeFile(
      path.join(STATE.wsRoot, "util.ts"),
      "export function triple(n: number): number { return n * 3; }\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(STATE.wsRoot, "main.ts"),
      'import { triple } from "./util";\nexport const val = triple(4);\n',
      "utf8",
    );
  });

  afterAll(async () => {
    disposeTsService(STATE.wsRoot);
    await fs.rm(STATE.wsRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("rejects path traversal on diagnostics/hover/definition/references/completions", async () => {
    const req1 = new NextRequest("http://127.0.0.1/api/lsp/diagnostics?path=../../etc/passwd");
    expect((await diagGet(req1)).status).toBe(400);

    const req2 = new NextRequest("http://127.0.0.1/api/lsp/hover", {
      method: "POST",
      body: JSON.stringify({ path: "../outside.ts", line: 1, col: 1 }),
    });
    expect((await hoverPost(req2)).status).toBe(400);
  });

  it("serves diagnostics (incl. dirty buffer), hover, definition, references, completions, and status", async () => {
    const statusRes = await statusGet(new NextRequest("http://127.0.0.1/api/lsp/status"));
    expect(statusRes.status).toBe(200);
    const statusJson = await statusRes.json();
    expect(statusJson.servers.some((s: { id: string; available: boolean }) => s.id === "typescript" && s.available)).toBe(true);

    const dRes = await diagPost(
      new NextRequest("http://127.0.0.1/api/lsp/diagnostics", {
        method: "POST",
        body: JSON.stringify({ path: "main.ts", content: 'import { triple } from "./util";\nexport const val: string = triple(4);\n' }),
      }),
    );
    expect(dRes.status).toBe(200);
    const dJson = await dRes.json();
    expect(dJson.diagnostics.length).toBeGreaterThanOrEqual(1);

    const hRes = await hoverPost(
      new NextRequest("http://127.0.0.1/api/lsp/hover", {
        method: "POST",
        body: JSON.stringify({
          path: "main.ts",
          line: 2,
          col: 22,
          content: 'import { triple } from "./util";\nexport const val = triple(4);\n',
        }),
      }),
    );
    expect(hRes.status).toBe(200);
    const hJson = await hRes.json();
    expect(hJson.hover?.contents).toContain("triple");

    const defRes = await defPost(
      new NextRequest("http://127.0.0.1/api/lsp/definition", {
        method: "POST",
        body: JSON.stringify({ path: "main.ts", line: 2, col: 22 }),
      }),
    );
    expect(defRes.status).toBe(200);
    const defJson = await defRes.json();
    expect(defJson.locations[0]?.path).toBe("util.ts");

    const refRes = await refsPost(
      new NextRequest("http://127.0.0.1/api/lsp/references", {
        method: "POST",
        body: JSON.stringify({ path: "util.ts", line: 1, col: 18 }),
      }),
    );
    expect(refRes.status).toBe(200);
    const refJson = await refRes.json();
    expect(refJson.locations.length).toBeGreaterThanOrEqual(2);

    const compRes = await compPost(
      new NextRequest("http://127.0.0.1/api/lsp/completions", {
        method: "POST",
        body: JSON.stringify({
          path: "main.ts",
          line: 2,
          col: 6,
          content: "const item = { zeta: 1, alpha: 2 };\nitem.",
          triggerCharacter: ".",
        }),
      }),
    );
    expect(compRes.status).toBe(200);
    const compJson = await compRes.json();
    expect(compJson.items.some((i: { label: string }) => i.label === "zeta")).toBe(true);
  });
});
