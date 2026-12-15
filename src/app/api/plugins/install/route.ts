import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import {
  MAX_PLUGIN_TOTAL_BYTES,
  installPluginFromManifest,
  installPluginFromUrl,
  installPluginFromZip,
} from "@/lib/plugins/installer";
import {
  withErrorHandler,
  parseJson,
  readRequestBodyBytesCapped,
  toPluginDTO,
  ok,
  apiError,
} from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";

const installBodySchema = z.object({
  mode: z.enum(["manifest", "url"]).default("manifest"),
  manifest: z.unknown().optional(),
  url: z.string().trim().min(1).max(2000).optional(),
  source: z.string().trim().max(500).optional(),
  sourceUrl: z.string().trim().max(2000).optional(),
  expectedSha256: z.string().trim().regex(/^[a-fA-F0-9]{64}$/).optional(),
  config: z.record(z.string(), z.string()).optional(),
});

export const POST = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();
  const limited = await withRateLimit(req, `plugins-install:${user.id}`, {
    capacity: 20,
    refillPerSec: 20 / 60,
  });
  if (limited) return limited;

  const contentType = req.headers.get("content-type") ?? "";
  if (contentType.includes("multipart/form-data")) {
    const uploadBytes = await readRequestBodyBytesCapped(req, MAX_PLUGIN_TOTAL_BYTES + 1_000_000);
    if (!uploadBytes) return apiError("Plugin archive exceeds 10MB limit.", 413);
    const form = await new Request("http://localhost/upload", {
      method: "POST",
      headers: req.headers,
      body: uploadBytes,
    }).formData();
    const file = form.get("file");
    const expectedSha256 =
      typeof form.get("expectedSha256") === "string"
        ? String(form.get("expectedSha256")).trim() || undefined
        : undefined;
    if (!(file instanceof File)) {
      return apiError("Upload must include a 'file' field.", 400);
    }
    if (file.size > MAX_PLUGIN_TOTAL_BYTES) {
      return apiError("Plugin archive exceeds 10MB limit.", 413);
    }
    const buf = Buffer.from(await file.arrayBuffer());
    try {
      if (file.name.toLowerCase().endsWith(".zip")) {
        const res = await installPluginFromZip(user.id, buf, {
          expectedSha256,
          source: "upload-zip",
        });
        return ok({ plugin: toPluginDTO(res.row), capabilities: res.capabilities });
      }
      const parsedJson = JSON.parse(buf.toString("utf8"));
      const res = await installPluginFromManifest(user.id, parsedJson, {
        source: "upload-json",
      });
      return ok({ plugin: toPluginDTO(res.row), capabilities: res.capabilities });
    } catch (err) {
      console.error("[plugins/install] archive install failed:", err instanceof Error ? err.message : err);
      return apiError("Plugin archive install failed.", 400);
    }
  }

  const body = await parseJson<unknown>(req);
  if (!body) return apiError("Invalid JSON body.", 400);

  const parsed = installBodySchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid plugin install payload.", 400, {
      details: parsed.error.flatten(),
    });
  }

  try {
    if (parsed.data.mode === "url") {
      if (!parsed.data.url) return apiError("url is required for URL/GitHub/npm install.", 400);
      const res = await installPluginFromUrl(user.id, parsed.data.url, {
        expectedSha256: parsed.data.expectedSha256,
        config: parsed.data.config,
      });
      return ok({ plugin: toPluginDTO(res.row), capabilities: res.capabilities });
    }

    if (!parsed.data.manifest) {
      return apiError("manifest object is required.", 400);
    }
    const res = await installPluginFromManifest(user.id, parsed.data.manifest, {
      source: parsed.data.source ?? "manifest",
      sourceUrl: parsed.data.sourceUrl,
      config: parsed.data.config,
    });
    return ok({ plugin: toPluginDTO(res.row), capabilities: res.capabilities });
  } catch (err) {
    console.error("[plugins/install] installation failed:", err instanceof Error ? err.message : err);
    return apiError("Plugin installation failed.", 400);
  }
});
