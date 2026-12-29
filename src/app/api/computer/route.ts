import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import {
  apiError,
  enforceLoopbackRequest,
  ok,
  parseJson,
  withErrorHandler,
} from "@/app/api/_lib/helpers";
import {
  captureHostComputerFrame,
  executeHostComputerAction,
  getHostComputerCapabilities,
  getHostComputerSnapshot,
  listHostComputerWindows,
  pauseHostComputerSession,
  startHostComputerSession,
  stopHostComputerSession,
} from "@/lib/computer-use-host";

export const dynamic = "force-dynamic";

const computerPostSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("start"),
    mode: z.enum(["observe", "ask", "autonomous"]).optional(),
  }),
  z.object({
    op: z.literal("pause"),
    reason: z.string().max(240).optional(),
  }),
  z.object({
    op: z.literal("stop"),
  }),
  z.object({
    op: z.literal("capture"),
    maxWidth: z.number().int().min(320).max(2560).optional(),
  }),
  z.object({
    op: z.literal("action"),
    action: z.discriminatedUnion("type", [
      z.object({
        type: z.literal("move"),
        x: z.number().int().optional(),
        y: z.number().int().optional(),
        elementId: z.number().int().positive().optional(),
        coordSpace: z.enum(["screen", "frame"]).optional(),
      }),
      z.object({
        type: z.literal("click"),
        x: z.number().int().optional(),
        y: z.number().int().optional(),
        elementId: z.number().int().positive().optional(),
        coordSpace: z.enum(["screen", "frame"]).optional(),
        button: z.enum(["left", "right", "middle"]).optional(),
        double: z.boolean().optional(),
      }),
      z.object({
        type: z.literal("scroll"),
        x: z.number().int().optional(),
        y: z.number().int().optional(),
        elementId: z.number().int().positive().optional(),
        coordSpace: z.enum(["screen", "frame"]).optional(),
        delta_y: z.number().int().min(-1200).max(1200),
      }),
      z.object({ type: z.literal("type_text"), text: z.string().max(2000) }),
      z.object({ type: z.literal("key"), key: z.string().min(1).max(64) }),
      z.object({
        type: z.literal("focus_window"),
        windowId: z.number().int().optional(),
        titleContains: z.string().max(200).optional(),
      }),
      z.object({
        type: z.literal("minimize_window"),
        windowId: z.number().int().optional(),
        titleContains: z.string().max(200).optional(),
      }),
      z.object({
        type: z.literal("minimize_all"),
        excludeTitleContains: z.string().max(200).optional(),
      }),
    ]),
  }),
]);

export const GET = withErrorHandler(async (req: NextRequest) => {
  const blocked = enforceLoopbackRequest(req);
  if (blocked) return blocked;
  const user = await requireUser();
  const limited = await withRateLimit(req, `computer-get:${user.id}`, {
    capacity: 30,
    refillPerSec: 1,
  });
  if (limited) return limited;

  const capabilities = getHostComputerCapabilities();
  const session = getHostComputerSnapshot();
  const includeWindows = new URL(req.url).searchParams.get("windows") === "1";
  const windows =
    includeWindows && capabilities.windowListSupported
      ? await listHostComputerWindows().catch(() => [])
      : [];

  return ok({ capabilities, session, windows });
});

export const POST = withErrorHandler(async (req: NextRequest) => {
  const blocked = enforceLoopbackRequest(req);
  if (blocked) return blocked;
  const user = await requireUser();
  const limited = await withRateLimit(req, `computer-post:${user.id}`, {
    capacity: 60,
    refillPerSec: 2,
  });
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  const parsed = computerPostSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid computer use request.", 400, {
      details: parsed.error.flatten(),
    });
  }

  const data = parsed.data;
  if (data.op === "start") {
    return ok({ session: startHostComputerSession(data.mode ?? "observe") });
  }
  if (data.op === "pause") {
    return ok({ session: pauseHostComputerSession(data.reason) });
  }
  if (data.op === "stop") {
    return ok({ session: stopHostComputerSession() });
  }
  if (data.op === "capture") {
    const frame = await captureHostComputerFrame(data.maxWidth ?? 960);
    return ok({ frame, session: getHostComputerSnapshot() });
  }

  const result = await executeHostComputerAction(data.action);
  return ok(result);
});
