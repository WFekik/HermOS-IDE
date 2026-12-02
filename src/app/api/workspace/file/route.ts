import { createHash } from "crypto";
import fs from "fs/promises";
import path from "path";
import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { z } from "zod";
import {
  getActiveWorkspace,
  ensureDefaultWorkspace,
  readFileWs,
  readFileRangeWs,
  writeFileWs,
  createFileWs,
  deletePathWs,
  mkdirWs,
  isSubpathOrEqual,
  safePath,
  safePathFromRoot,
  FileConflictError,
  MAX_FILE_BYTES,
} from "@/lib/workspace";
import { ARTIFACTS_DIR } from "@/lib/paths";
import { parseJson, apiError, ok, withErrorHandler } from "@/app/api/_lib/helpers";
import {
  MEDIA_AND_DOC_MIME_TYPES,
  IMAGE_MIME_TYPES,
  statRegularFile,
  buildStatEtag,
  matchesIfNoneMatch,
  parseByteRange,
  fileReadStream,
} from "@/app/api/_lib/http-cache";
import { noNulBytes, byteCappedContent } from "@/lib/validation";

export const dynamic = "force-dynamic";

const pathSchema = z.string().trim().min(1).max(300).refine(noNulBytes, {
  message: "Invalid path.",
});

const writeSchema = z.object({
  path: pathSchema,
  content: byteCappedContent(MAX_FILE_BYTES),
  expectedHash: z.string().trim().min(1).max(128).optional(),
  expectedMtimeMs: z.number().finite().nonnegative().optional(),
}).refine((d) => noNulBytes(d.content), {
  message: "Content cannot contain NUL bytes",
  path: ["content"],
});

const createSchema = z.object({
  path: pathSchema,
  type: z.enum(["file", "dir"]).default("file"),
  content: byteCappedContent(MAX_FILE_BYTES).optional(),
}).refine((d) => d.content === undefined || noNulBytes(d.content), {
  message: "Content cannot contain NUL bytes",
  path: ["content"],
});

async function resolveWs(userId: string) {
  return (await getActiveWorkspace(userId)) ?? (await ensureDefaultWorkspace(userId));
}

const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Resolve the artifact roots for a request.
 *
 * `conversationId` arrives from the query string, so it is validated and
 * containment-checked before being used as a path segment: an escaped
 * conversation root would make every absolute-path read below resolve against
 * an attacker-chosen directory (arbitrary local file access).
 */
function resolveArtifactRoots(
  userId: string,
  conversationIdParam: string | null,
): { userDir: string; conversationDir: string | null; invalid: boolean } {
  const userDir = path.join(ARTIFACTS_DIR, userId);
  const conversationId = (conversationIdParam ?? "").trim();
  if (!conversationId) return { userDir, conversationDir: null, invalid: false };
  if (!CONVERSATION_ID_RE.test(conversationId)) {
    return { userDir, conversationDir: null, invalid: true };
  }
  const conversationDir = path.resolve(userDir, conversationId);
  if (!isSubpathOrEqual(conversationDir, path.resolve(userDir))) {
    return { userDir, conversationDir: null, invalid: true };
  }
  return { userDir, conversationDir, invalid: false };
}

/**
 * Find an artifact by name under the user's artifact directory.
 *
 * Artifacts live at `<artifacts>/<userId>/<conversationId>/<filename>`, so the
 * same basename can exist under several conversation subdirectories. Prefer a
 * path-mirroring candidate first, then the most recently modified match.
 */
async function findBestArtifact(dir: string, requestedRel: string): Promise<string | null> {
  const targetName = path.basename(requestedRel).toLowerCase();
  const matches: string[] = [];

  const walk = async (current: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(/* turbopackIgnore: true */ current, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs: string[] = [];
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        subdirs.push(fullPath);
      } else if (entry.isFile() && entry.name.toLowerCase() === targetName) {
        matches.push(fullPath);
      }
    }
    if (subdirs.length > 0) {
      await Promise.all(subdirs.map(walk));
    }
  };
  await walk(dir);

  if (matches.length === 0) return null;

  const dirLower = dir.toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "");
  const relLower = requestedRel.replace(/\\/g, "/").toLowerCase();
  const relIdx = relLower.indexOf(dirLower);
  const suffix = (relIdx >= 0 ? relLower.slice(relIdx + dirLower.length) : relLower).replace(/^\/+/, "");
  if (suffix.includes("/")) {
    const normalized = (p: string) => p.replace(/\\/g, "/").toLowerCase();
    const exact = matches.find((m) => normalized(m).endsWith(`/${suffix}`));
    if (exact) return exact;
  }

  const stats = await Promise.all(
    matches.map(async (m) => ({ path: m, stat: await statRegularFile(m) })),
  );
  let best: string | null = null;
  let bestMtime = 0;
  for (const item of stats) {
    if (item.stat && item.stat.mtimeMs > bestMtime) {
      best = item.path;
      bestMtime = item.stat.mtimeMs;
    }
  }
  return best;
}

function buildTextFileHeaders(etag: string): Record<string, string> {
  return {
    ETag: etag,
    "Cache-Control": "private, no-cache",
  };
}

function conditionalNotModified(req: NextRequest, etag: string): NextResponse | null {
  if (!matchesIfNoneMatch(req.headers.get("if-none-match"), etag)) return null;
  return new NextResponse(null, { status: 304, headers: buildTextFileHeaders(etag) });
}

async function readUnpagedTextOrBinary(
  absPath: string,
  relPath: string,
  stat: { size: number; mtimeMs: number },
  etag: string,
): Promise<NextResponse> {
  const ext = path.extname(relPath).toLowerCase();
  const imageMime = IMAGE_MIME_TYPES[ext];
  if (imageMime) {
    const content = `[Image: ${path.basename(relPath)} (${imageMime}, ${stat.size} bytes)]`;
    return ok(
      {
        content,
        file: {
          path: relPath,
          content,
          size: stat.size,
          isBinary: true,
          isImage: true,
          mimeType: imageMime,
          mtimeMs: stat.mtimeMs,
        },
      },
      buildTextFileHeaders(etag),
    );
  }
  if (stat.size > MAX_FILE_BYTES) {
    return apiError(`File too large to open as text (${stat.size} bytes, max ${MAX_FILE_BYTES}).`, 413);
  }
  const buf = await fs.readFile(/* turbopackIgnore: true */ absPath);
  if (buf.subarray(0, 8192).includes(0)) {
    const content = `(binary file: ${stat.size} bytes — cannot be displayed as text)`;
    return ok(
      {
        content,
        file: { path: relPath, content, size: stat.size, isBinary: true, mtimeMs: stat.mtimeMs },
      },
      buildTextFileHeaders(etag),
    );
  }
  const content = buf.toString("utf8");
  const hash = createHash("sha256").update(buf).digest("hex");
  return ok(
    {
      content,
      file: { path: relPath, content, size: stat.size, isBinary: false, hash, mtimeMs: stat.mtimeMs },
    },
    buildTextFileHeaders(etag),
  );
}

export const GET = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();

  const limited = await withRateLimit(req, `ws-files:${user.id}`, RATE_LIMITS.terminal);
  if (limited) return limited;

  const url = new URL(req.url);
  const rawRel = url.searchParams.get("path") || "";
  if (!rawRel) return apiError("Missing path query.", 400);
  // NUL bytes are invalid in every path API — reject as a 400 instead of
  // letting fs throw an unhandled ERR_INVALID_ARG_VALUE.
  if (rawRel.includes("\u0000")) return apiError("Invalid path.", 400);
  // Strip file:// prefix so clicking file:// links in rendered markdown
  // resolves correctly instead of returning a silent 500.
  const rel = rawRel.replace(/^file:\/\/\//i, "").replace(/^file:\/\//i, "");

  const {
    userDir: artifactUserDir,
    conversationDir: conversationArtifactDir,
    invalid: invalidConversation,
  } = resolveArtifactRoots(user.id, url.searchParams.get("conversationId"));
  if (invalidConversation) return apiError("Invalid conversation.", 400);

  // Raw binary streaming for images, video, audio, and media files
  if (url.searchParams.get("raw") === "true") {
    const ws = await resolveWs(user.id);
    const cleanPath = rel;

    let absPath = safePath(user.id, ws.name, cleanPath, ws.rootDir);
    let stat = absPath ? await statRegularFile(absPath) : null;

    if (!absPath && path.isAbsolute(cleanPath)) {
      const candidate =
        (conversationArtifactDir ? safePathFromRoot(conversationArtifactDir, cleanPath) : null) ??
        safePathFromRoot(artifactUserDir, cleanPath);
      if (candidate) {
        const candidateStat = await statRegularFile(candidate);
        if (candidateStat) {
          absPath = candidate;
          stat = candidateStat;
        }
      }
    }
    if (!stat && conversationArtifactDir && cleanPath === path.basename(cleanPath)) {
      const direct = path.join(conversationArtifactDir, cleanPath);
      const candidate = safePathFromRoot(conversationArtifactDir, direct);
      if (candidate) {
        const candidateStat = await statRegularFile(candidate);
        if (candidateStat) {
          absPath = candidate;
          stat = candidateStat;
        }
      }
    }
    if (!absPath) return apiError("Invalid path.", 400);
    if (!stat) return apiError("Image file not found.", 404);

    const ext = path.extname(cleanPath).toLowerCase();
    const contentType = MEDIA_AND_DOC_MIME_TYPES[ext] || "application/octet-stream";
    // SVG/HTML/XML XSS mitigation: force download via Content-Disposition: attachment
    // and isolate via CSP sandbox + nosniff so scripts cannot run in app origin.
    const riskyInline = /(text\/html|application\/xhtml\+xml|text\/xml|application\/xml|image\/svg\+xml)/i.test(contentType);
    const filename = path.basename(cleanPath) || "file";
    const disposition = riskyInline
      ? `attachment; filename="${encodeURIComponent(filename)}"`
      : `inline; filename="${encodeURIComponent(filename)}"`;

    const etag = riskyInline ? null : buildStatEtag(absPath, stat, "raw");
    const lastModified = stat.mtime.toUTCString();
    const baseHeaders: Record<string, string> = {
      "Content-Type": contentType,
      "Content-Disposition": disposition,
      "X-Content-Type-Options": "nosniff",
      ...(riskyInline
        ? {
            "Content-Security-Policy": "sandbox",
            "Cache-Control": "private, no-store",
          }
        : {
            "Accept-Ranges": "bytes",
            ETag: etag!,
            "Last-Modified": lastModified,
            "Cache-Control": "private, no-cache",
          }),
    };

    if (etag && matchesIfNoneMatch(req.headers.get("if-none-match"), etag)) {
      return new NextResponse(null, {
        status: 304,
        headers: {
          ETag: etag,
          "Last-Modified": lastModified,
          "Cache-Control": "private, no-cache",
          "Accept-Ranges": "bytes",
        },
      });
    }

    if (!riskyInline) {
      const range = parseByteRange(req.headers.get("range"), stat.size);
      if (range) {
        if (!range.ok) {
          return new NextResponse(null, {
            status: 416,
            headers: { "Content-Range": `bytes */${stat.size}` },
          });
        }
        const chunkLen = range.end - range.start + 1;
        return new NextResponse(fileReadStream(absPath, { start: range.start, end: range.end }), {
          status: 206,
          headers: {
            ...baseHeaders,
            "Content-Length": String(chunkLen),
            "Content-Range": `bytes ${range.start}-${range.end}/${stat.size}`,
          },
        });
      }
    }

    const body = stat.size === 0 ? new Uint8Array(0) : fileReadStream(absPath);
    return new NextResponse(body, {
      status: 200,
      headers: {
        ...baseHeaders,
        "Content-Length": String(stat.size),
      },
    });
  }

  const startRaw = url.searchParams.get("start");
  const endRaw = url.searchParams.get("end");
  const hasStart = startRaw !== null;
  const hasEnd = endRaw !== null;

  if (hasStart || hasEnd) {
    if (!hasStart || !hasEnd) {
      return apiError("Both 'start' and 'end' query params are required for range reads.", 400);
    }
    const startNum = Number.parseInt(startRaw, 10);
    const endNum = Number.parseInt(endRaw, 10);
    if (!Number.isFinite(startNum) || !Number.isFinite(endNum)) {
      return apiError("'start' and 'end' must be integers.", 400);
    }
    if (startNum < 1) return apiError("'start' must be ≥ 1.", 400);
    if (endNum < startNum) {
      return apiError("'end' must be ≥ 'start'.", 400);
    }
    const ws = await resolveWs(user.id);
    const absPath = safePath(user.id, ws.name, rel, ws.rootDir);
    const stat = absPath ? await statRegularFile(absPath) : null;
    const etag = absPath && stat ? buildStatEtag(absPath, stat, `range:${startNum}:${endNum}`) : null;
    if (etag) {
      const notMod = conditionalNotModified(req, etag);
      if (notMod) return notMod;
    }
    const range = await readFileRangeWs(user.id, ws.name, rel, startNum, endNum, ws.rootDir);
    return ok({ file: range }, etag ? buildTextFileHeaders(etag) : undefined);
  }

  const ws = await resolveWs(user.id);

  // Only short-circuit explicit absolute paths (e.g. direct artifact paths or
  // absolute paths inside the workspace). Relative paths check the workspace
  // FIRST so conversation artifacts never shadow workspace files of the same name.
  if (path.isAbsolute(rel)) {
    const artifactAbs =
      (conversationArtifactDir ? safePathFromRoot(conversationArtifactDir, rel) : null) ??
      safePathFromRoot(artifactUserDir, rel);
    const workspaceAbs = safePathFromRoot(ws.rootDir, rel);
    const resolvedAbs = artifactAbs ?? workspaceAbs;

    if (resolvedAbs) {
      const stat = await statRegularFile(resolvedAbs);
      if (stat) {
        const isPagedWorkspace = Boolean(workspaceAbs && stat.size > 500_000 && !(path.extname(rel).toLowerCase() in IMAGE_MIME_TYPES));
        const etag = buildStatEtag(resolvedAbs, stat, isPagedWorkspace ? "range:1:1000" : undefined);
        const notMod = conditionalNotModified(req, etag);
        if (notMod) return notMod;

        if (isPagedWorkspace) {
          const range = await readFileRangeWs(user.id, ws.name, rel, 1, 1000, ws.rootDir);
          return ok({ content: range.content, file: range }, buildTextFileHeaders(etag));
        }
        return readUnpagedTextOrBinary(resolvedAbs, rel, stat, etag);
      }
    }
  }

  const absPath = safePath(user.id, ws.name, rel, ws.rootDir);
  const wsStat = absPath ? await statRegularFile(absPath) : null;
  let wsEtag: string | undefined;

  if (absPath && wsStat) {
    const isImage = path.extname(rel).toLowerCase() in IMAGE_MIME_TYPES;
    const isPaged = !isImage && wsStat.size > 500_000;
    wsEtag = buildStatEtag(absPath, wsStat, isPaged ? "range:1:1000" : undefined);
    const notMod = conditionalNotModified(req, wsEtag);
    if (notMod) return notMod;

    // Auto-page files > 500 KB to initial 1,000 line chunk to prevent browser freezes
    if (isPaged) {
      const range = await readFileRangeWs(user.id, ws.name, rel, 1, 1000, ws.rootDir);
      return ok({ content: range.content, file: range }, buildTextFileHeaders(wsEtag));
    }
  }

  try {
    const file = await readFileWs(user.id, ws.name, rel, undefined, ws.rootDir);
    return ok({ content: file.content, file }, wsEtag ? buildTextFileHeaders(wsEtag) : undefined);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "";
    if (message !== "File not found." && message !== "Invalid path.") {
      throw err;
    }

    // Artifact fallback: artifacts live outside the workspace at
    // <artifacts>/<userId>/<conversationId>/<filename>. Only fall back for
    // requests scoped to the user's own artifact directory.
    const isBareFilename = rel === path.basename(rel);
    const isArtifactScoped = path.isAbsolute(rel) && safePathFromRoot(artifactUserDir, rel) !== null;
    if (isBareFilename || isArtifactScoped) {
      let foundArtifactPath: string | null = null;
      if (conversationArtifactDir) {
        const directConvPath = path.join(conversationArtifactDir, path.basename(rel));
        const scoped = safePathFromRoot(artifactUserDir, directConvPath);
        if (scoped && (await statRegularFile(scoped))) {
          foundArtifactPath = scoped;
        }
      }
      if (!foundArtifactPath && !conversationArtifactDir) {
        foundArtifactPath = await findBestArtifact(artifactUserDir, rel);
      }
      if (foundArtifactPath) {
        const stat = await statRegularFile(foundArtifactPath);
        if (stat) {
          const etag = buildStatEtag(foundArtifactPath, stat);
          const notMod = conditionalNotModified(req, etag);
          if (notMod) return notMod;
          return readUnpagedTextOrBinary(foundArtifactPath, foundArtifactPath, stat, etag);
        }
      }
    }

    return apiError("File not found.", 404);
  }
});

export const PUT = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();

  const limited = await withRateLimit(req, `ws-files-write:${user.id}`, RATE_LIMITS.terminal);
  if (limited) return limited;

  const body = await parseJson<any>(req);
  const parsed = writeSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid write request.", 400, {
      details: parsed.error.flatten(),
    });
  }

  const ws = await resolveWs(user.id);
  try {
    const res = await writeFileWs(user.id, ws.name, parsed.data.path, parsed.data.content, ws.rootDir, {
      expectedHash: parsed.data.expectedHash,
      expectedMtimeMs: parsed.data.expectedMtimeMs,
    });
    return ok({ file: res });
  } catch (e) {
    if (e instanceof FileConflictError) {
      return apiError(e.message, 409, {
        code: "FILE_CONFLICT",
        path: e.path,
        diskHash: e.diskHash,
        diskMtimeMs: e.diskMtimeMs,
        diskContent: e.diskContent,
      });
    }
    // writeFileWs validates too (defense in depth behind the schema): map
    // its client errors to 400 so they never surface as 500s.
    const msg = e instanceof Error ? e.message : "Write failed.";
    if (msg === "Invalid path." || msg.startsWith("Content too large") || msg.startsWith("Refusing to save")) {
      return apiError(msg, 400);
    }
    throw e;
  }
});

export const POST = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();

  const limited = await withRateLimit(req, `ws-files-write:${user.id}`, RATE_LIMITS.terminal);
  if (limited) return limited;

  const body = await parseJson<any>(req);
  const parsed = createSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid create request.", 400, {
      details: parsed.error.flatten(),
    });
  }

  const ws = await resolveWs(user.id);
  if (parsed.data.type === "dir") {
    // Directory creation is not a file write — a folder named `evil.bat`
    // is harmless.
    const res = await mkdirWs(user.id, ws.name, parsed.data.path, ws.rootDir);
    return ok({ dir: res });
  }
  try {
    const res = await createFileWs(user.id, ws.name, parsed.data.path, parsed.data.content ?? "", ws.rootDir);
    return ok({ file: res });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Create failed.";
    if (msg === "Invalid path." || msg.startsWith("Content too large") || msg.startsWith("Refusing to save")) {
      return apiError(msg, 400);
    }
    throw e;
  }
});

export const DELETE = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();

  const limited = await withRateLimit(req, `ws-files-write:${user.id}`, RATE_LIMITS.terminal);
  if (limited) return limited;

  const url = new URL(req.url);
  const rel = url.searchParams.get("path") || "";
  if (!rel) return apiError("Missing path query.", 400);
  if (rel.includes("\u0000")) return apiError("Invalid path.", 400);

  const ws = await resolveWs(user.id);
  try {
    const res = await deletePathWs(user.id, ws.name, rel, ws.rootDir);
    return ok({ deleted: res });
  } catch (e) {
    // Fail-closed guards (sibling-workspace refusal, unverifiable boundary)
    // are client-actionable rejections, not server faults — map them like
    // PUT/POST. Only genuine verification failures stay 500.
    const msg = e instanceof Error ? e.message : "Delete failed.";
    if (
      msg === "Invalid path." ||
      msg === "Cannot delete workspace root." ||
      msg.startsWith("Refusing to delete")
    ) {
      return apiError(msg, 400);
    }
    throw e;
  }
});
