import { NextRequest } from "next/server";
import { z } from "zod";
import {
  apiError,
  enforceLoopbackRequest,
  ok,
  parseJson,
  unauthorized,
  withErrorHandler,
} from "@/app/api/_lib/helpers";
import { withRateLimit } from "@/lib/rate-limit";
import { requireUser } from "@/lib/session";
import { noNulBytes } from "@/lib/validation";
import {
  clearUserRecentBackgroundCommands,
  ensureDefaultWorkspace,
  getActiveWorkspace,
  listUserBackgroundCommands,
  readFileWs,
  readTree,
  stopAllUserBackgroundCommands,
  stopBackgroundCommandDetailed,
} from "@/lib/workspace";
import { detectWorkspaceQuickTasks, flattenWorkspaceFilePaths } from "@/lib/workspace-tasks";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const postSchema = z.object({
  action: z.enum(["stop", "stop_all", "clear_recent"]),
  commandId: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .refine(noNulBytes, { message: "Invalid commandId." })
    .optional(),
  conversationId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .refine(noNulBytes, { message: "Invalid conversationId." })
    .optional(),
});

/**
 * GET /api/workspace/commands?conversationId=<optional>
 * Returns active running background commands (after liveness reaping), recent completed
 * commands ring, and the current serverBootId.
 */
export const GET = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `ws-commands:${user.id}`, {
    capacity: 120,
    refillPerSec: 120 / 60,
  });
  if (limited) return limited;

  const url = new URL(req.url);
  const convParam = url.searchParams.get("conversationId")?.trim();
  const conversationId = convParam ? convParam.slice(0, 128) : undefined;
  const includeTasks = url.searchParams.get("includeTasks") === "1" || url.searchParams.get("includeTasks") === "true";

  const base = listUserBackgroundCommands(user.id, conversationId);
  if (!includeTasks) {
    return ok(base);
  }

  let ws = await getActiveWorkspace(user.id);
  if (!ws) ws = await ensureDefaultWorkspace(user.id);
  const tree = await readTree(user.id, ws.name, 4, ws.rootDir).catch(() => []);
  const filePaths = flattenWorkspaceFilePaths(tree);
  const quickTasks = await detectWorkspaceQuickTasks({
    filePaths,
    platform: process.platform === "win32" ? "win32" : "posix",
    readFile: async (relPath) => {
      try {
        const res = await readFileWs(user.id, ws.name, relPath, 256 * 1024, ws.rootDir);
        return res.content;
      } catch {
        return null;
      }
    },
  });

  return ok({
    ...base,
    workspaceId: ws.id,
    quickTasks,
  });
});

/**
 * POST /api/workspace/commands
 * body { action: "stop" | "stop_all" | "clear_recent", commandId?, conversationId? }
 */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const blocked = enforceLoopbackRequest(req);
  if (blocked) return blocked;

  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `ws-commands-mut:${user.id}`, {
    capacity: 60,
    refillPerSec: 60 / 60,
  });
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (body === null) return apiError("Invalid JSON body.", 400);
  const parsed = postSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid payload.", 400, { details: parsed.error.flatten() });
  }

  const { action, commandId, conversationId } = parsed.data;
  let stoppedCount = 0;

  if (action === "stop") {
    if (!commandId && !conversationId) {
      return apiError("Missing commandId or conversationId.", 400);
    }
    const res = stopBackgroundCommandDetailed(user.id, conversationId ?? "", commandId);
    stoppedCount = res.stopped ? 1 : 0;
  } else if (action === "stop_all") {
    const res = stopAllUserBackgroundCommands(user.id, conversationId);
    stoppedCount = res.stoppedCount;
  } else if (action === "clear_recent") {
    clearUserRecentBackgroundCommands(user.id, conversationId);
  }

  return ok({
    ok: true,
    stoppedCount,
    ...listUserBackgroundCommands(user.id, conversationId),
  });
});
