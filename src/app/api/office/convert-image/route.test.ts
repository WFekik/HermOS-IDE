import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { requireUserMock, withRateLimitMock, convertMock } = vi.hoisted(() => ({
  requireUserMock: vi.fn(),
  withRateLimitMock: vi.fn(),
  convertMock: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  requireUser: requireUserMock,
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: withRateLimitMock,
}));

vi.mock("@/lib/office/image-convert", () => ({
  convertUnsupportedImageToPng: convertMock,
}));

import { POST } from "./route";

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

function makeRequest(body: unknown): NextRequest {
  return new NextRequest("http://127.0.0.1:3000/api/office/convert-image", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("/api/office/convert-image", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireUserMock.mockResolvedValue({ id: "user-1", role: "user" });
    withRateLimitMock.mockResolvedValue(null);
  });

  it("returns 401 when unauthenticated", async () => {
    requireUserMock.mockRejectedValueOnce(new Error("Unauthorized"));
    const res = await POST(
      makeRequest({ dataUri: `data:image/x-emf;base64,${VALID_PNG.toString("base64")}` }),
    );
    expect(res.status).toBe(401);
  });

  it("rejects unsupported MIME types", async () => {
    const res = await POST(
      makeRequest({ dataUri: `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}` }),
    );
    expect(res.status).toBe(400);
    expect(convertMock).not.toHaveBeenCalled();
  });

  it("rejects invalid payloads", async () => {
    const res = await POST(makeRequest({ dataUri: "short" }));
    expect(res.status).toBe(400);
    expect(convertMock).not.toHaveBeenCalled();
  });

  it("converts valid EMF/WMF/TIFF data URIs and returns PNG dataUri", async () => {
    const payload = Buffer.from([0x01, 0x00, 0x00, 0x00, ...new Array(40).fill(0x00)]);
    payload.write(" EMF", 40, "ascii");
    convertMock.mockResolvedValueOnce({ buffer: VALID_PNG, mimeType: "image/png" });

    const res = await POST(
      makeRequest({ dataUri: `data:image/x-emf;base64,${payload.toString("base64")}` }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; dataUri: string };
    expect(json.ok).toBe(true);
    expect(json.dataUri).toBe(`data:image/png;base64,${VALID_PNG.toString("base64")}`);
    expect(convertMock).toHaveBeenCalledTimes(1);
    expect(convertMock).toHaveBeenCalledWith(expect.any(Buffer), "image/x-emf");
  });

  it("returns 422 when conversion fails", async () => {
    convertMock.mockResolvedValueOnce(null);
    const raw = Buffer.from([0xd7, 0xcd, 0xc6, 0x9a, 0x00, 0x00, 0x00, 0x00]);
    const res = await POST(
      makeRequest({ dataUri: `data:image/x-wmf;base64,${raw.toString("base64")}` }),
    );
    expect(res.status).toBe(422);
  });
});
