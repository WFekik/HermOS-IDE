import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import { NextRequest } from "next/server";

const STATE = vi.hoisted(() => {
  const base = `${process.env.TEMP || process.env.TMPDIR || "/tmp"}/hermos-att-post-${process.pid}`;
  let seq = 0;
  return {
    base,
    uploads: `${base}/uploads`,
    nextId: () => `att-${++seq}`,
    created: [] as Array<{ id: string; name: string; type: string; size: number; path: string }>,
  };
});

vi.mock("@/lib/paths", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/paths")>();
  return { ...actual, UPLOADS_ROOT: STATE.uploads };
});

vi.mock("@/lib/session", () => ({
  requireUser: async () => ({ id: "user-1", email: "test@hermos.local" }),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: async () => null,
}));

vi.mock("@/lib/db", () => ({
  db: {
    conversation: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === "conv-1" ? { userId: "user-1" } : null,
    },
    attachment: {
      create: ({ data }: { data: { name: string; type: string; size: number; path: string } }) => ({
        __data: data,
      }),
    },
    $transaction: async (ops: Array<{ __data: { name: string; type: string; size: number; path: string } }>) => {
      return ops.map((op) => {
        const rec = { id: STATE.nextId(), ...op.__data };
        STATE.created.push(rec);
        return { id: rec.id, name: rec.name, type: rec.type, size: rec.size };
      });
    },
  },
}));

import { POST } from "./route";

describe("POST /api/conversations/[id]/attachments", () => {
  beforeEach(async () => {
    STATE.created = [];
    await fs.rm(STATE.base, { recursive: true, force: true });
  });

  afterAll(async () => {
    await fs.rm(STATE.base, { recursive: true, force: true });
  });

  it("uploads multiple files concurrently, sniffs octet-stream text, and preserves order", async () => {
    const fd = new FormData();
    fd.append("file", new File([new Uint8Array([137, 80, 78, 71])], "pic.png", { type: "image/png" }));
    fd.append("file", new File(["hello plain text"], "notes.log", { type: "application/octet-stream" }));
    fd.append("file", new File([new Uint8Array([0, 1, 2, 3])], "raw.bin", { type: "application/octet-stream" }));

    const req = new NextRequest("http://127.0.0.1/api/conversations/conv-1/attachments", {
      method: "POST",
      body: fd,
    });
    const res = await POST(req, { params: Promise.resolve({ id: "conv-1" }) });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.attachments).toHaveLength(3);
    expect(json.attachments.map((a: { name: string }) => a.name)).toEqual(["pic.png", "notes.log", "raw.bin"]);
    expect(json.attachments[0].type).toBe("image/png");
    expect(json.attachments[1].type).toBe("text/plain");
    expect(json.attachments[2].type).toBe("application/octet-stream");

    for (const rec of STATE.created) {
      const stat = await fs.stat(rec.path);
      expect(stat.size).toBe(rec.size);
    }
  });

  it("validates all files upfront before writing partial files when one file has an invalid type", async () => {
    const fd = new FormData();
    fd.append("file", new File(["ok"], "ok.txt", { type: "text/plain" }));
    fd.append("file", new File(["bad"], "bad.exe", { type: "application/x-msdownload" }));

    const req = new NextRequest("http://127.0.0.1/api/conversations/conv-1/attachments", {
      method: "POST",
      body: fd,
    });
    const res = await POST(req, { params: Promise.resolve({ id: "conv-1" }) });
    expect(res.status).toBe(415);
    expect(STATE.created).toHaveLength(0);
  });
});
