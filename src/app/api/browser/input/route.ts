import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import {
  withErrorHandler,
  parseJson,
  ok,
  apiError,
  unauthorized,
} from "@/app/api/_lib/helpers";
import { sendBrowserInput } from "@/lib/browser-stream";
import { resolveRequestBrowserKey } from "@/app/api/browser/_lib";
import { z } from "zod";

export const dynamic = "force-dynamic";

// Sized for continuous pointer moves, wheel scrolls, and keystrokes.
const INPUT_RATE = { capacity: 300, refillPerSec: 120 };

const mouseSchema = z.object({
  type: z.literal("input_mouse"),
  eventType: z.enum(["mouseMoved", "mousePressed", "mouseReleased", "mouseWheel"]),
  x: z.number().finite().min(-10000).max(20000),
  y: z.number().finite().min(-10000).max(20000),
  button: z.enum(["left", "right", "middle", "none"]).optional(),
  buttons: z.number().int().min(0).max(64).optional(),
  clickCount: z.number().int().min(0).max(10).optional(),
  deltaX: z.number().finite().min(-20000).max(20000).optional(),
  deltaY: z.number().finite().min(-20000).max(20000).optional(),
  modifiers: z.number().int().min(0).max(64).optional(),
});

const keyboardSchema = z.object({
  type: z.literal("input_keyboard"),
  eventType: z.enum(["keyDown", "keyUp", "rawKeyDown", "char"]),
  key: z.string().max(64).optional(),
  code: z.string().max(64).optional(),
  text: z.string().max(1000).optional(),
  unmodifiedText: z.string().max(1000).optional(),
  windowsVirtualKeyCode: z.number().int().min(0).max(65535).optional(),
  nativeVirtualKeyCode: z.number().int().min(0).max(65535).optional(),
  modifiers: z.number().int().min(0).max(64).optional(),
  autoRepeat: z.boolean().optional(),
  isKeypad: z.boolean().optional(),
  location: z.number().int().min(0).max(3).optional(),
});

const touchSchema = z.object({
  type: z.literal("input_touch"),
  eventType: z.enum(["touchStart", "touchEnd", "touchMove", "touchCancel"]),
  touchPoints: z
    .array(
      z.object({
        x: z.number().finite(),
        y: z.number().finite(),
        id: z.number().int().optional(),
      }),
    )
    .max(10),
  modifiers: z.number().int().min(0).max(64).optional(),
});

const insertTextSchema = z.object({
  type: z.literal("insert_text"),
  text: z.string().min(1).max(2000),
});

const inputSchema = z.discriminatedUnion("type", [
  mouseSchema,
  keyboardSchema,
  touchSchema,
  insertTextSchema,
]);

export const POST = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `browser-input:${user.id}`, INPUT_RATE);
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (!body) return apiError("Invalid JSON body.", 400);
  const parsed = inputSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid input payload.", 400, { details: parsed.error.flatten() });
  }

  const sessionKey = resolveRequestBrowserKey(req, user.id, body);
  const r = await sendBrowserInput(sessionKey, parsed.data);
  if (!r.ok) return apiError(r.error || "Failed to send browser input.", 422);
  return ok({ ok: true });
});
