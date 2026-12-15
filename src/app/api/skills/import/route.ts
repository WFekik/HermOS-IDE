import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { getActiveWorkspace } from "@/lib/workspace";
import {
  importSkillFromMarkdown,
  importSkillFromUrl,
  importSkillFromLocalPath,
  importSkillFromZip,
  importSkillFiles,
} from "@/lib/skills/loader";
import {
  withErrorHandler,
  parseJson,
  readRequestBodyBytesCapped,
  toPluginDTO,
  ok,
  apiError,
} from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";

const MAX_SKILL_UPLOAD_BYTES = 5 * 1024 * 1024;

const importBodySchema = z.object({
  mode: z.enum(["markdown", "url", "local", "files"]).default("markdown"),
  name: z.string().trim().max(80).optional(),
  content: z.string().max(1_000_000).optional(),
  url: z.string().trim().url().max(2000).optional(),
  localPath: z.string().trim().max(1000).optional(),
  sourceUrl: z.string().trim().max(2000).optional(),
  files: z
    .array(
      z.object({
        path: z.string().min(1).max(400),
        content: z.string().max(1_000_000),
      }),
    )
    .max(100)
    .optional(),
});

export const POST = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();
  const limited = await withRateLimit(req, `skills-import:${user.id}`, {
    capacity: 20,
    refillPerSec: 20 / 60,
  });
  if (limited) return limited;

  const contentType = req.headers.get("content-type") ?? "";
  if (contentType.includes("multipart/form-data")) {
    const uploadBytes = await readRequestBodyBytesCapped(req, MAX_SKILL_UPLOAD_BYTES + 1_000_000);
    if (!uploadBytes) return apiError("Uploaded skill archive exceeds 5MB limit.", 413);
    const form = await new Request("http://localhost/upload", {
      method: "POST",
      headers: req.headers,
      body: uploadBytes,
    }).formData();
    const file = form.get("file");
    const name = typeof form.get("name") === "string" ? String(form.get("name")) : undefined;
    if (!(file instanceof File)) {
      return apiError("Upload must include a 'file' field.", 400);
    }
    if (file.size > MAX_SKILL_UPLOAD_BYTES) {
      return apiError("Uploaded skill archive exceeds 5MB limit.", 413);
    }
    const buf = Buffer.from(await file.arrayBuffer());
    if (file.name.toLowerCase().endsWith(".zip")) {
      const result = await importSkillFromZip(user.id, buf, {
        nameOverride: name,
        source: "upload-zip",
      });
      return ok({ skill: toPluginDTO(result.row) });
    }
    const result = await importSkillFromMarkdown(user.id, buf.toString("utf8"), {
      nameOverride: name,
      source: "upload",
    });
    return ok({ skill: toPluginDTO(result.row) });
  }

  const body = await parseJson<unknown>(req);
  if (!body) return apiError("Invalid JSON body.", 400);

  const parsed = importBodySchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid skill import payload.", 400, {
      details: parsed.error.flatten(),
    });
  }

  const { mode, name, content, url, localPath, sourceUrl, files } = parsed.data;

  try {
    if (mode === "markdown") {
      if (!content?.trim()) return apiError("content is required for markdown import.", 400);
      const res = await importSkillFromMarkdown(user.id, content, {
        nameOverride: name,
        source: sourceUrl ? "store" : "local",
        sourceUrl,
      });
      return ok({ skill: toPluginDTO(res.row) });
    }

    if (mode === "url") {
      if (!url) return apiError("url is required for URL/GitHub import.", 400);
      const res = await importSkillFromUrl(user.id, url, { nameOverride: name });
      return ok({ skill: toPluginDTO(res.row) });
    }

    if (mode === "local") {
      if (!localPath) return apiError("localPath is required for local import.", 400);
      const workspaceDir = (await getActiveWorkspace(user.id).catch(() => null))?.rootDir ?? null;
      const res = await importSkillFromLocalPath(user.id, localPath, workspaceDir, {
        nameOverride: name,
      });
      return ok({ skill: toPluginDTO(res.row) });
    }

    if (!files?.length) {
      return apiError("files array is required for folder import.", 400);
    }
    const res = await importSkillFiles(user.id, files, {
      nameOverride: name,
      source: "local-folder",
      sourceUrl,
    });
    return ok({ skill: toPluginDTO(res.row) });
  } catch (err) {
    console.error("[skills/import] failed:", err instanceof Error ? err.message : err);
    return apiError("Skill import failed.", 400);
  }
});
