import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { mkdir, writeFile } from "fs/promises";
import { createWriteStream } from "fs";
import path from "path";
import { db } from "@/lib/db";
import { UPLOADS_ROOT } from "@/lib/paths";
import {
  isAllowedAttachmentType,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from "@/lib/validation";
import crypto from "crypto";
import { enforceLoopbackRequest, readRequestBodyBytesCapped } from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";

const UPLOAD_CONCURRENCY = 4;

/**
 * POST /api/conversations/[id]/attachments
 *
 * Upload one or more files to be used as chat attachments.
 * Accepts multipart/form-data with multiple `file` fields.
 *
 * Returns `{ attachments: AttachmentDTO[] }` where each entry has the
 * persisted `id` the client sends back on the next ChatRequest.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const blocked = enforceLoopbackRequest(req);
  if (blocked) return blocked;
  let user;
  try {
    user = await requireUser();
  } catch {
    return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
  }

  const limited = await withRateLimit(req, `attachments:${user.id}`, {
    capacity: 20,
    refillPerSec: 1,
  });
  if (limited) return limited;

  const conversationId = (await params).id;

  const conversation = await db.conversation.findUnique({
    where: { id: conversationId },
    select: { userId: true },
  });
  if (!conversation || conversation.userId !== user.id) {
    return new Response(JSON.stringify({ error: "Conversation not found" }), { status: 404 });
  }

  const uploadBytes = await readRequestBodyBytesCapped(
    req,
    MAX_ATTACHMENTS_PER_MESSAGE * MAX_ATTACHMENT_BYTES + 1_000_000,
  );
  if (!uploadBytes) {
    return new Response(JSON.stringify({ error: "Upload exceeds size limit." }), { status: 413 });
  }
  let formData: FormData;
  try {
    formData = await new Request("http://localhost/upload", {
      method: "POST",
      headers: req.headers,
      body: uploadBytes,
    }).formData();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid multipart body" }), { status: 400 });
  }

  const files: File[] = [];
  for (const [key, value] of formData.entries()) {
    if (key === "file" && value instanceof File) {
      files.push(value);
    }
  }

  if (files.length === 0) {
    return new Response(JSON.stringify({ error: "No files provided. Use field name 'file'." }), { status: 400 });
  }
  if (files.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return new Response(
      JSON.stringify({ error: `Too many files. Max ${MAX_ATTACHMENTS_PER_MESSAGE} per request.` }),
      { status: 400 },
    );
  }

  // Validate all files upfront before touching disk or DB.
  for (const file of files) {
    if (file.size > MAX_ATTACHMENT_BYTES) {
      return new Response(
        JSON.stringify({
          error: `File "${file.name}" exceeds ${MAX_ATTACHMENT_BYTES / 1000 / 1000} MB limit (${file.size} bytes).`,
        }),
        { status: 413 },
      );
    }
    const fileType = file.type || "application/octet-stream";
    if (!isAllowedAttachmentType(fileType)) {
      return new Response(
        JSON.stringify({
          error: `File type "${fileType}" for "${file.name}" is not allowed. Accepted: images, text files, PDFs, and common office/doc formats.`,
        }),
        { status: 415 },
      );
    }
  }

  const uploadDir = path.join(UPLOADS_ROOT, user.id);
  await mkdir(/* turbopackIgnore: true */ uploadDir, { recursive: true });

  const prepared: Array<{
    name: string;
    type: string;
    size: number;
    dest: string;
  }> = new Array(files.length);

  let cursor = 0;
  const workerCount = Math.min(UPLOAD_CONCURRENCY, files.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < files.length) {
        const idx = cursor++;
        const file = files[idx];
        const fileType = file.type || "application/octet-stream";
        const ext = path.extname(file.name) || ".bin";
        const dest = path.join(/* turbopackIgnore: true */ uploadDir, `${crypto.randomUUID()}${ext}`);
        const resolvedType = await writeAttachmentAndSniffType(file, dest, fileType);
        prepared[idx] = {
          name: file.name,
          type: resolvedType,
          size: file.size,
          dest,
        };
      }
    }),
  );

  const created = await db.$transaction(
    prepared.map((p) =>
      db.attachment.create({
        data: {
          conversationId,
          userId: user.id,
          name: p.name,
          type: p.type,
          size: p.size,
          path: p.dest,
        },
        select: { id: true, name: true, type: true, size: true },
      }),
    ),
  );

  return NextResponse.json({ attachments: created });
}

async function writeAttachmentAndSniffType(
  file: File,
  dest: string,
  fileType: string,
): Promise<string> {
  const needsSniff = fileType === "application/octet-stream";
  if (typeof file.stream === "function") {
    const reader = file.stream().getReader();
    const out = createWriteStream(/* turbopackIgnore: true */ dest);
    let sniffedBytes = 0;
    let sawNul = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (needsSniff && sniffedBytes < 1024 && !sawNul) {
          const limit = Math.min(value.byteLength, 1024 - sniffedBytes);
          for (let i = 0; i < limit; i++) {
            if (value[i] === 0) {
              sawNul = true;
              break;
            }
          }
          sniffedBytes += limit;
        }
        if (!out.write(value)) {
          await new Promise<void>((resolve, reject) => {
            out.once("drain", resolve);
            out.once("error", reject);
          });
        }
      }
      await new Promise<void>((resolve, reject) => {
        out.end((err?: Error | null) => (err ? reject(err) : resolve()));
      });
    } catch (err) {
      out.destroy();
      await reader.cancel().catch(() => {});
      throw err;
    }

    return needsSniff && !sawNul ? "text/plain" : fileType;
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  let resolvedType = fileType;
  if (needsSniff && looksLikeText(buffer)) {
    resolvedType = "text/plain";
  }
  await writeFile(/* turbopackIgnore: true */ dest, buffer);
  return resolvedType;
}

function looksLikeText(buf: Buffer): boolean {
  if (buf.length === 0) return true;
  const limit = Math.min(buf.length, 1024);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return false;
  }
  return true;
}
