import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/db", () => ({ db: {} }));

describe("GET /api/health", () => {
  const TOKEN = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

  beforeEach(() => {
    vi.resetModules();
    process.env.HOSTNAME = "127.0.0.1";
    process.env.HERMOS_DESKTOP = "true";
    process.env.HERMOS_INSTANCE_TOKEN = TOKEN;
  });

  afterEach(() => {
    delete process.env.HERMOS_DESKTOP;
    delete process.env.HERMOS_INSTANCE_TOKEN;
  });

  const makeReq = (headers: Record<string, string> = {}) =>
    new NextRequest("http://127.0.0.1:3000/api/health", {
      headers: { host: "127.0.0.1:3000", ...headers },
    });

  it("requires the instance token and never echoes it back", async () => {
    const { GET } = await import("./route");

    const unauth = await GET(makeReq());
    expect(unauth.status).toBe(401);

    const res = await GET(makeReq({ "x-hermos-instance-token": TOKEN }));
    expect(res.status).toBe(200);
    expect(res.headers.get("X-HermOS-Instance")).toBe("hermos");
    expect(res.headers.get("X-HermOS-Instance-Token")).toBeNull();
    const body = await res.json();
    expect(body.status).toBe("healthy");
  });
});
