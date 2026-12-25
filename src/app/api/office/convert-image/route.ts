import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { apiError, unauthorized, withErrorHandler } from "@/app/api/_lib/helpers";
import { convertUnsupportedImageToPng } from "@/lib/office/image-convert";

export const dynamic = "force-dynamic";

const MAX_ENCODED_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_CONVERT_BODY_BYTES = Math.ceil((MAX_ENCODED_IMAGE_BYTES * 4) / 3) + 1024;
const ALLOWED_INPUT_DATA_URI_RE =
  /^data:(image\/(?:x-emf|emf|x-wmf|wmf|tiff|tif)|application\/octet-stream);base64,([A-Za-z0-9+/=\r\n]+)$/i;

const ConvertImageSchema = z.object({
  dataUri: z.string().min(20).max(Math.ceil((MAX_ENCODED_IMAGE_BYTES * 4) / 3) + 128),
});

export const POST = withErrorHandler(async (req: NextRequest): Promise<Response> => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }

  const limited = await withRateLimit(req, `office-convert-img:${user.id}`, {
    capacity: 60,
    refillPerSec: 2,
  });
  if (limited) return limited;

  const contentLen = Number.parseInt(req.headers.get("content-length") || "", 10);
  if (Number.isFinite(contentLen) && contentLen > MAX_CONVERT_BODY_BYTES) {
    return apiError("Image exceeds conversion size limit.", 413);
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return apiError("Invalid JSON request body.", 400);
  }

  const parsed = ConvertImageSchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiError("Invalid image payload.", 400);
  }

  const match = ALLOWED_INPUT_DATA_URI_RE.exec(parsed.data.dataUri.trim());
  if (!match) {
    return apiError("Unsupported image format for conversion.", 400);
  }

  const mimeHint = match[1].toLowerCase();
  const decoded = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
  if (decoded.byteLength === 0 || decoded.byteLength > MAX_ENCODED_IMAGE_BYTES) {
    return apiError("Image exceeds conversion size limit.", 413);
  }

  const converted = await convertUnsupportedImageToPng(decoded, mimeHint);
  if (!converted) {
    return apiError("Could not convert embedded image format.", 422);
  }

  return NextResponse.json({
    ok: true,
    dataUri: `data:${converted.mimeType};base64,${converted.buffer.toString("base64")}`,
  });
});
