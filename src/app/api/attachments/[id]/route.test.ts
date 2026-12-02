import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import path from "path";
import { NextRequest } from "next/server";

const STATE = vi.hoisted(() => {
  const base = `${process.env.TEMP || process.env.TMPDIR || "/tmp"}/hermos-att-get-${process.pid}`;
  return {
    base,
    uploads: `${base}/uploads`,
    attachments: new Map<string, {
      id: string;
      conversationId: string;
      userId: string;
      name: string;
      type: string;
      size: number;
      path: string;
      conversation: { userId: string };
    }>(),
  };
});

vi.mock("@/lib/paths", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/paths")>();
  return { ...actual, UPLOADS_ROOT: STATE.uploads };
});

vi.mock("@/lib/session", () => ({
  requireUser: async () => ({ id: "user-1", email: "test@hermos.local" }),
}));

vi.mock("@/lib/db", () => ({
  db: {
    attachment: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        STATE.attachments.get(where.id) ?? null,
    },
  },
}));

import { GET } from "./route";

describe("GET /api/attachments/[id] — streaming, conditional cache, and range", () => {
  let imgPath: string;
  let svgPath: string;

  beforeAll(async () => {
    await fs.mkdir(path.join(STATE.uploads, "user-1"), { recursive: true });
    imgPath = path.join(STATE.uploads, "user-1", "photo.png");
    svgPath = path.join(STATE.uploads, "user-1", "vector.svg");
    await fs.writeFile(imgPath, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
    await fs.writeFile(svgPath, "<svg><script>alert(1)</script></svg>");
  });

  beforeEach(() => {
    STATE.attachments.clear();
    STATE.attachments.set("att-img", {
      id: "att-img",
      conversationId: "conv-1",
      userId: "user-1",
      name: "photo.png",
      type: "image/png",
      size: 8,
      path: imgPath,
      conversation: { userId: "user-1" },
    });
    STATE.attachments.set("att-svg", {
      id: "att-svg",
      conversationId: "conv-1",
      userId: "user-1",
      name: "vector.svg",
      type: "image/svg+xml",
      size: 36,
      path: svgPath,
      conversation: { userId: "user-1" },
    });
    STATE.attachments.set("att-other", {
      id: "att-other",
      conversationId: "conv-2",
      userId: "user-2",
      name: "secret.png",
      type: "image/png",
      size: 8,
      path: imgPath,
      conversation: { userId: "user-2" },
    });
  });

  afterAll(async () => {
    await fs.rm(STATE.base, { recursive: true, force: true });
  });

  it("streams attachment bytes with ETag, immutable cache, 304, and 206 byte ranges", async () => {
    const res = await GET(
      new NextRequest("http://127.0.0.1/api/attachments/att-img"),
      { params: Promise.resolve({ id: "att-img" }) },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    const etag = res.headers.get("etag")!;
    expect(etag).toBeTruthy();
    expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));

    const notMod = await GET(
      new NextRequest("http://127.0.0.1/api/attachments/att-img", {
        headers: { "if-none-match": etag },
      }),
      { params: Promise.resolve({ id: "att-img" }) },
    );
    expect(notMod.status).toBe(304);

    const partial = await GET(
      new NextRequest("http://127.0.0.1/api/attachments/att-img", {
        headers: { range: "bytes=2-5" },
      }),
      { params: Promise.resolve({ id: "att-img" }) },
    );
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toBe("bytes 2-5/8");
    expect(Buffer.from(await partial.arrayBuffer())).toEqual(Buffer.from([3, 4, 5, 6]));
  });

  it("enforces ownership and sandboxes risky inline SVG/HTML downloads", async () => {
    const denied = await GET(
      new NextRequest("http://127.0.0.1/api/attachments/att-other"),
      { params: Promise.resolve({ id: "att-other" }) },
    );
    expect(denied.status).toBe(404);

    const svgRes = await GET(
      new NextRequest("http://127.0.0.1/api/attachments/att-svg"),
      { params: Promise.resolve({ id: "att-svg" }) },
    );
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-disposition")).toContain("attachment;");
    expect(svgRes.headers.get("content-security-policy")).toContain("sandbox");
  });
});
