import { NextRequest, NextResponse } from "next/server";
import path from "path";
import fs from "fs/promises";
import { existsSync } from "fs";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { resolveWorkspace, ensureDefaultWorkspace, safePath } from "@/lib/workspace";
import { apiError, unauthorized, withErrorHandler } from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";

const MAX_OFFICE_FILE_BYTES = 100 * 1024 * 1024;

const OFFICE_MIME_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xlsm": "application/vnd.ms-excel.sheet.macroEnabled.12",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
};

function sanitizeContentDispositionFilename(rawName: string): {
  ascii: string;
  encoded: string;
} {
  const base = path.basename(rawName).replace(/[\r\n"]/g, "_") || "document";
  const ascii = base.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(base).replace(/['()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return { ascii, encoded };
}

export const GET = withErrorHandler(async (req: NextRequest): Promise<Response> => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }

  const limited = await withRateLimit(req, `office-file:${user.id}`, {
    capacity: 40,
    refillPerSec: 40 / 60,
  });
  if (limited) return limited;

  const searchParams = req.nextUrl.searchParams;
  const docPath = searchParams.get("path") || "";
  if (!docPath) {
    return apiError("Missing path parameter.", 400);
  }
  if (docPath.includes("\u0000")) {
    return apiError("Invalid path.", 400);
  }

  const requestedWsId = searchParams.get("workspaceId") || undefined;
  const ws = (await resolveWorkspace(user.id, requestedWsId)) ?? (await ensureDefaultWorkspace(user.id));

  const abs = safePath(user.id, ws.name, docPath, ws.rootDir);
  if (!abs) {
    return apiError("Access denied.", 403);
  }

  const ext = path.extname(abs).toLowerCase();
  const mimeType = OFFICE_MIME_TYPES[ext];
  if (!mimeType) {
    return apiError("Unsupported office file type.", 403);
  }

  if (!existsSync(abs)) {
    return apiError("Document not found.", 404);
  }

  const stat = await fs.stat(abs);
  if (!stat.isFile()) {
    return apiError("Document not found.", 404);
  }
  if (stat.size > MAX_OFFICE_FILE_BYTES) {
    return apiError("Office file exceeds maximum preview size.", 413);
  }

  const bytes = await fs.readFile(abs);
  const downloadParam = searchParams.get("download");
  const dispositionParam = searchParams.get("disposition");
  const isAttachment =
    downloadParam === "1" ||
    downloadParam === "true" ||
    dispositionParam === "attachment" ||
    ext !== ".pdf";
  const dispMode =
    dispositionParam === "inline" && ext === ".pdf"
      ? "inline"
      : isAttachment
      ? "attachment"
      : "inline";

  const { ascii, encoded } = sanitizeContentDispositionFilename(path.basename(abs));
  const headers = new Headers({
    "Content-Type": mimeType,
    "Content-Length": String(bytes.byteLength),
    "Content-Disposition": `${dispMode}; filename="${ascii}"; filename*=UTF-8''${encoded}`,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "SAMEORIGIN",
    "Content-Security-Policy": "frame-ancestors 'self'",
    "Cache-Control": "private, no-store",
  });

  return new NextResponse(new Uint8Array(bytes), {
    status: 200,
    headers,
  });
});
