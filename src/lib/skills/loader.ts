import fs from "node:fs";
import path from "node:path";
import AdmZip from "adm-zip";
import { APP_DATA_DIR, safeUserId } from "@/lib/paths";
import { fetchWithSsrf } from "@/lib/ai/ssrf-fetch";
import { db } from "@/lib/db";
import { bumpIntegrationsVersion } from "@/lib/integrations-cache";
import { getSystemUserId } from "@/app/api/_lib/helpers";
import { getBuiltinSkill, listBuiltinSkills } from "@/lib/skills/catalog";

const MAX_SKILL_FILES = 100;
const MAX_SKILL_TOTAL_BYTES = 5 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

export interface ParsedSkillDocument {
  name: string;
  description: string;
  version: string;
  instructions: string;
  allowedTools: string[];
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  rawContent: string;
}

export interface DiskSkillEntry {
  id: string;
  name: string;
  description: string;
  version: string;
  instructions: string;
  allowedTools: string[];
  scope: "workspace" | "user";
  source: string;
  filePath: string;
  enabled: boolean;
}

export interface LoadedSkillInstructions {
  id: string;
  name: string;
  description: string;
  instructions: string;
  allowedTools: string[];
  sourceUrl?: string;
  scope: "db" | "workspace" | "user" | "builtin";
}

export function getUserSkillsDir(userId: string): string {
  return path.join(APP_DATA_DIR, "skills", safeUserId(userId));
}

export function normalizeSkillSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || "custom-skill";
}

function stripQuotes(val: string): string {
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseListValue(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed
      .slice(1, -1)
      .split(",")
      .map((s) => stripQuotes(s))
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return trimmed
    .split(/[\s,]+/)
    .map((s) => stripQuotes(s))
    .filter(Boolean);
}

/**
 * Parses an agentskills.io SKILL.md document (YAML frontmatter + Markdown instructions).
 */
export function parseSkillMarkdown(
  rawContent: string,
  fallbackName?: string,
): ParsedSkillDocument {
  const normalized = rawContent.replace(/\r\n/g, "\n");
  let frontmatterBlock = "";
  let body = normalized;

  if (normalized.startsWith("---\n")) {
    const endIdx = normalized.indexOf("\n---\n", 4);
    if (endIdx !== -1) {
      frontmatterBlock = normalized.slice(4, endIdx);
      body = normalized.slice(endIdx + 5).trim();
    } else if (normalized.endsWith("\n---")) {
      frontmatterBlock = normalized.slice(4, normalized.length - 4);
      body = "";
    }
  } else {
    body = normalized.trim();
  }

  const scalars: Record<string, string> = {};
  const listFields: Record<string, string[]> = {};
  const metadata: Record<string, string> = {};

  const lines = frontmatterBlock.split("\n");
  let currentKey: string | null = null;
  let inMetadata = false;

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;

    if (inMetadata && /^\s{2,}[a-zA-Z0-9_-]+:/.test(line)) {
      const m = line.trim().match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
      if (m) {
        metadata[m[1]] = stripQuotes(m[2]);
      }
      continue;
    }

    if (currentKey && /^\s*-\s+/.test(line)) {
      const item = stripQuotes(line.replace(/^\s*-\s+/, ""));
      if (item) {
        listFields[currentKey] ??= [];
        listFields[currentKey].push(item);
      }
      continue;
    }

    inMetadata = false;
    const match = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (!match) continue;

    const key = match[1];
    const value = match[2].trim();
    currentKey = key;

    if (key === "metadata" && !value) {
      inMetadata = true;
      continue;
    }

    if (!value) continue;

    if (value.startsWith("[") && value.endsWith("]")) {
      listFields[key] = parseListValue(value);
    } else {
      scalars[key] = stripQuotes(value);
    }
  }

  const name = normalizeSkillSlug(scalars.name || fallbackName || "custom-skill");
  let description = scalars.description || "";
  if (!description && body) {
    const firstNonHeading = body
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("#"));
    description = firstNonHeading ? firstNonHeading.slice(0, 240) : `${name} skill`;
  }

  const rawAllowed =
    listFields["allowed-tools"] ??
    listFields.allowedTools ??
    (scalars["allowed-tools"]
      ? parseListValue(scalars["allowed-tools"])
      : scalars.allowedTools
        ? parseListValue(scalars.allowedTools)
        : []);

  return {
    name,
    description: description || `${name} skill`,
    version: scalars.version || metadata.version || "1.0.0",
    instructions: body,
    allowedTools: rawAllowed,
    license: scalars.license,
    compatibility: scalars.compatibility,
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    rawContent: normalized,
  };
}

function readSkillDirSafe(
  rootDir: string,
  scope: "workspace" | "user",
  sourceLabel: string,
): DiskSkillEntry[] {
  if (!fs.existsSync(rootDir)) return [];
  const rootReal = fs.realpathSync(rootDir);
  const results: DiskSkillEntry[] = [];

  for (const dirent of fs.readdirSync(rootReal, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    if (dirent.name.startsWith(".") || dirent.name.startsWith("__")) continue;

    const skillDir = path.join(rootReal, dirent.name);
    const skillMd = path.join(skillDir, "SKILL.md");
    if (!fs.existsSync(skillMd)) continue;

    try {
      const realFile = fs.realpathSync(skillMd);
      if (!realFile.startsWith(rootReal + path.sep)) continue;
      const stat = fs.statSync(realFile);
      if (!stat.isFile() || stat.size > MAX_SINGLE_FILE_BYTES) continue;

      const content = fs.readFileSync(realFile, "utf8");
      const parsed = parseSkillMarkdown(content, dirent.name);
      results.push({
        id: `${scope}:${sourceLabel}:${parsed.name}`,
        name: parsed.name,
        description: parsed.description,
        version: parsed.version,
        instructions: parsed.instructions,
        allowedTools: parsed.allowedTools,
        scope,
        source: sourceLabel,
        filePath: realFile,
        enabled: true,
      });
    } catch {
      // Ignore unreadable or malformed skill folders rather than failing discovery.
    }
  }

  return results;
}

/**
 * Discovers SKILL.md files in active workspace (.agents/skills, .hermos/skills).
 */
export function scanWorkspaceSkills(workspaceDir?: string | null): DiskSkillEntry[] {
  if (!workspaceDir) return [];
  const seen = new Set<string>();
  const entries: DiskSkillEntry[] = [];

  const candidates = [
    { dir: path.join(workspaceDir, ".agents", "skills"), label: ".agents/skills" },
    { dir: path.join(workspaceDir, ".hermos", "skills"), label: ".hermos/skills" },
  ];

  for (const c of candidates) {
    for (const item of readSkillDirSafe(c.dir, "workspace", c.label)) {
      if (seen.has(item.name)) continue;
      seen.add(item.name);
      entries.push(item);
    }
  }

  return entries;
}

export function scanUserDiskSkills(userId: string): DiskSkillEntry[] {
  return readSkillDirSafe(getUserSkillsDir(userId), "user", "local");
}

function safeResolveUnder(baseDir: string, relPath: string): string {
  const cleanRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleanRel || cleanRel.includes("\0")) {
    throw new Error(`Invalid relative skill file path: ${relPath}`);
  }
  const segments = cleanRel.split("/");
  if (segments.some((s) => s === ".." || s === ".")) {
    throw new Error(`Path traversal rejected in skill bundle: ${relPath}`);
  }
  const resolved = path.resolve(baseDir, cleanRel);
  const resolvedBase = path.resolve(baseDir);
  if (resolved !== resolvedBase && !resolved.startsWith(resolvedBase + path.sep)) {
    throw new Error(`Resolved skill file escapes target directory: ${relPath}`);
  }
  return resolved;
}

function validateSkillBundleFiles(
  targetDir: string,
  files: Array<{ path: string; content: Buffer | string }>,
): Array<{ absPath: string; buf: Buffer }> {
  if (files.length === 0 || files.length > MAX_SKILL_FILES) {
    throw new Error(`Skill bundle must contain 1-${MAX_SKILL_FILES} files.`);
  }

  let totalBytes = 0;
  return files.map((f) => {
    const buf = typeof f.content === "string" ? Buffer.from(f.content, "utf8") : f.content;
    if (buf.length > MAX_SINGLE_FILE_BYTES) {
      throw new Error(`Skill file ${f.path} exceeds 1MB limit.`);
    }
    totalBytes += buf.length;
    if (totalBytes > MAX_SKILL_TOTAL_BYTES) {
      throw new Error("Skill bundle exceeds 5MB total size limit.");
    }
    return { absPath: safeResolveUnder(targetDir, f.path), buf };
  });
}

export async function importSkillFiles(
  userId: string,
  files: Array<{ path: string; content: Buffer | string }>,
  options: { nameOverride?: string; source?: string; sourceUrl?: string } = {},
) {
  const normalized = files.map((f) => ({
    path: f.path.replace(/\\/g, "/").replace(/^\.?\//, ""),
    content: f.content,
  }));

  // Strip a common leading folder wrapper if present (e.g. "my-skill/SKILL.md" -> "SKILL.md").
  const rootSkill = normalized.find((f) => f.path.toLowerCase() === "skill.md");
  let stripped = normalized;
  let skillMdEntry = rootSkill;

  if (!skillMdEntry) {
    const firstMd = normalized.find((f) => /(^|\/)skill\.md$/i.test(f.path));
    if (!firstMd) {
      throw new Error("No SKILL.md file found in imported skill.");
    }
    const prefix = firstMd.path.slice(0, firstMd.path.lastIndexOf("/") + 1);
    stripped = normalized
      .filter((f) => f.path.startsWith(prefix))
      .map((f) => ({ path: f.path.slice(prefix.length), content: f.content }))
      .filter((f) => f.path.length > 0);
    skillMdEntry = stripped.find((f) => f.path.toLowerCase() === "skill.md");
  }

  if (!skillMdEntry) {
    throw new Error("Unable to resolve SKILL.md inside bundle.");
  }

  const rawText =
    typeof skillMdEntry.content === "string"
      ? skillMdEntry.content
      : skillMdEntry.content.toString("utf8");
  const parsed = parseSkillMarkdown(rawText, options.nameOverride);
  const slug = options.nameOverride ? normalizeSkillSlug(options.nameOverride) : parsed.name;

  const userDir = getUserSkillsDir(userId);
  const targetDir = safeResolveUnder(userDir, slug);
  const validated = validateSkillBundleFiles(targetDir, stripped);
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });
  for (const item of validated) {
    fs.mkdirSync(path.dirname(item.absPath), { recursive: true });
    fs.writeFileSync(item.absPath, item.buf);
  }

  const manifest = {
    format: "agentskills-md",
    instructions: parsed.instructions,
    rawContent: parsed.rawContent,
    allowedTools: parsed.allowedTools,
    license: parsed.license,
    compatibility: parsed.compatibility,
    metadata: parsed.metadata,
    sourceUrl: options.sourceUrl,
    skillPath: path.join(targetDir, "SKILL.md"),
    tools: [
      {
        name: `skill_${slug.replace(/-/g, "_")}`,
        description: parsed.description,
        handler: "instructions",
        instructions: parsed.instructions,
        allowedTools: parsed.allowedTools,
        inputSchema: {
          type: "object",
          properties: {
            context: {
              type: "string",
              description: "Optional context or task question for applying this skill",
            },
          },
        },
      },
    ],
  };

  const row = await db.plugin.upsert({
    where: { userId_name: { userId, name: slug } },
    update: {
      description: parsed.description,
      type: "skill",
      version: parsed.version,
      source: options.source || options.sourceUrl || "local",
      enabled: true,
      manifest: JSON.stringify(manifest),
    },
    create: {
      userId,
      name: slug,
      description: parsed.description,
      type: "skill",
      version: parsed.version,
      source: options.source || options.sourceUrl || "local",
      enabled: true,
      manifest: JSON.stringify(manifest),
    },
  });

  bumpIntegrationsVersion(userId);
  return { row, parsed, targetDir };
}

export async function importSkillFromMarkdown(
  userId: string,
  content: string,
  options: { nameOverride?: string; source?: string; sourceUrl?: string } = {},
) {
  return importSkillFiles(userId, [{ path: "SKILL.md", content }], options);
}

/**
 * Extracts and imports a SKILL.md bundle from a ZIP archive with strict Zip-Slip protection.
 */
export async function importSkillFromZip(
  userId: string,
  zipBuffer: Buffer,
  options: { nameOverride?: string; source?: string; sourceUrl?: string } = {},
) {
  const zip = new AdmZip(zipBuffer);
  const entries = zip.getEntries();
  if (entries.length > MAX_SKILL_FILES * 2) {
    throw new Error("ZIP archive contains too many entries.");
  }

  const extracted: Array<{ path: string; content: Buffer }> = [];
  let totalBytes = 0;

  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const entryName = entry.entryName.replace(/\\/g, "/");
    if (
      !entryName ||
      path.isAbsolute(entryName) ||
      entryName.includes("\0") ||
      entryName.split("/").some((seg) => seg === ".." || seg === ".")
    ) {
      throw new Error(`Unsafe ZIP entry path rejected: ${entry.entryName}`);
    }
    // Reject symlinks in Unix external attributes (0o120000).
    const unixMode = (entry.header.attr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new Error(`Symlink ZIP entry rejected: ${entry.entryName}`);
    }

    if (entry.header.size > MAX_SINGLE_FILE_BYTES) {
      throw new Error(`ZIP entry ${entry.entryName} exceeds 1MB limit.`);
    }
    totalBytes += entry.header.size;
    if (totalBytes > MAX_SKILL_TOTAL_BYTES) {
      throw new Error("Extracted skill ZIP exceeds 5MB limit.");
    }
    const data = entry.getData();
    if (data.length > MAX_SINGLE_FILE_BYTES) {
      throw new Error(`ZIP entry ${entry.entryName} exceeds 1MB limit.`);
    }
    extracted.push({ path: entryName, content: data });
  }

  return importSkillFiles(userId, extracted, options);
}

function resolveCandidateSkillUrls(inputUrl: string): string[] {
  const parsed = new URL(inputUrl);
  if (parsed.hostname === "github.com") {
    const parts = parsed.pathname.split("/").filter(Boolean);
    // https://github.com/<owner>/<repo>/blob/<branch>/<path>/SKILL.md
    if (parts.length >= 5 && parts[2] === "blob") {
      const [owner, repo, , branch, ...rest] = parts;
      return [`https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${rest.join("/")}`];
    }
    // https://github.com/<owner>/<repo>/tree/<branch>/<subpath>
    if (parts.length >= 4 && parts[2] === "tree") {
      const [owner, repo, , branch, ...rest] = parts;
      const subpath = rest.join("/");
      const base = subpath ? `${subpath}/SKILL.md` : "SKILL.md";
      return [`https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${base}`];
    }
    // https://github.com/<owner>/<repo>
    if (parts.length >= 2) {
      const [owner, repo] = parts;
      const cleanRepo = repo.replace(/\.git$/, "");
      return [
        `https://raw.githubusercontent.com/${owner}/${cleanRepo}/main/SKILL.md`,
        `https://raw.githubusercontent.com/${owner}/${cleanRepo}/master/SKILL.md`,
      ];
    }
  }
  return [inputUrl];
}

export async function importSkillFromUrl(
  userId: string,
  url: string,
  options: { nameOverride?: string } = {},
) {
  const candidates = resolveCandidateSkillUrls(url);
  let lastError = "Failed to fetch SKILL.md";

  for (const candidate of candidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetchWithSsrf(candidate, {
        method: "GET",
        headers: {
          Accept: "text/markdown, text/plain, application/zip, */*",
          "User-Agent": "HermOS-IDE/1.0",
        },
        signal: controller.signal,
      });

      if (!res.ok) {
        lastError = `HTTP ${res.status} fetching ${candidate}`;
        continue;
      }

      const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
      const isZip = contentType.includes("zip") || candidate.toLowerCase().endsWith(".zip");
      const arrayBuf = await res.arrayBuffer();
      if (arrayBuf.byteLength > MAX_SKILL_TOTAL_BYTES) {
        throw new Error("Remote skill exceeds 5MB limit.");
      }

      if (isZip) {
        return importSkillFromZip(userId, Buffer.from(arrayBuf), {
          nameOverride: options.nameOverride,
          source: "github",
          sourceUrl: url,
        });
      }

      const text = Buffer.from(arrayBuf).toString("utf8");
      if (text.trimStart().startsWith("<!DOCTYPE") || text.trimStart().startsWith("<html")) {
        lastError = `URL returned HTML instead of SKILL.md (${candidate})`;
        continue;
      }

      const fallbackSlug =
        options.nameOverride ||
        (() => {
          const segments = new URL(url).pathname.split("/").filter(Boolean);
          const idx = segments.findIndex((s) => s.toLowerCase() === "skill.md");
          if (idx > 0) return segments[idx - 1];
          return segments[segments.length - 1]?.replace(/\.md$/i, "");
        })();

      return importSkillFromMarkdown(userId, text, {
        nameOverride: fallbackSlug,
        source: url.includes("github") ? "github" : "url",
        sourceUrl: url,
      });
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error(lastError);
}

export async function importSkillFromLocalPath(
  userId: string,
  localPath: string,
  workspaceDir?: string | null,
  options: { nameOverride?: string } = {},
) {
  const resolved = path.resolve(localPath);
  const allowedRoots = [getUserSkillsDir(userId), ...(workspaceDir ? [path.resolve(workspaceDir)] : [])];
  const isAllowed = allowedRoots.some(
    (root) => resolved === root || resolved.startsWith(root + path.sep),
  );
  if (!isAllowed) {
    throw new Error("Local skill path must be inside the active workspace or user skills directory.");
  }
  // Symlink-aware re-check: a lexical prefix match can be escaped by a symlink
  // planted inside an allowed root, so re-verify against realpath'd roots.
  let realResolved: string;
  try {
    realResolved = fs.realpathSync(resolved);
  } catch {
    throw new Error("Local skill path does not exist.");
  }
  const isAllowedReal = allowedRoots.some((root) => {
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      return false;
    }
    return realResolved === realRoot || realResolved.startsWith(realRoot + path.sep);
  });
  if (!isAllowedReal) {
    throw new Error("Local skill path must be inside the active workspace or user skills directory.");
  }

  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    const content = fs.readFileSync(resolved, "utf8");
    const fallbackName =
      options.nameOverride || path.basename(path.dirname(resolved));
    return importSkillFromMarkdown(userId, content, {
      nameOverride: fallbackName,
      source: "local",
    });
  }

  if (stat.isDirectory()) {
    const collected: Array<{ path: string; content: Buffer }> = [];
    const walk = (dir: string, relBase: string) => {
      if (collected.length > MAX_SKILL_FILES) {
        throw new Error(`Skill directory exceeds ${MAX_SKILL_FILES} files.`);
      }
      for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (dirent.name.startsWith(".git") || dirent.name === "node_modules") continue;
        const abs = path.join(dir, dirent.name);
        const rel = relBase ? `${relBase}/${dirent.name}` : dirent.name;
        if (dirent.isDirectory()) {
          walk(abs, rel);
        } else if (dirent.isFile()) {
          const buf = fs.readFileSync(abs);
          collected.push({ path: rel, content: buf });
        }
      }
    };
    walk(resolved, "");
    return importSkillFiles(userId, collected, {
      nameOverride: options.nameOverride || path.basename(resolved),
      source: "local",
    });
  }

  throw new Error("Unsupported local skill path.");
}

export function deleteSkillStorage(userId: string, slugOrName: string): void {
  try {
    const userDir = getUserSkillsDir(userId);
    const targetDir = safeResolveUnder(userDir, normalizeSkillSlug(slugOrName));
    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
  } catch {
    // Non-fatal if already removed or external.
  }
}

/**
 * Loads full SKILL.md instructions for an enabled skill by id or name
 * (checks DB rows first, then workspace/user SKILL.md directories).
 */
export async function loadSkillInstructions(
  userId: string,
  skillIdOrName: string,
  workspaceDir?: string | null,
): Promise<LoadedSkillInstructions | null> {
  const systemId = await getSystemUserId();
  const rows = await db.plugin.findMany({
    where: {
      type: "skill",
      enabled: true,
      NOT: { name: { startsWith: "__" } },
      OR: [{ userId }, { userId: systemId }],
    },
  });

  // Prefer user-owned row over system row when both share the same name.
  const userRow = rows.find(
    (r) => r.userId === userId && (r.id === skillIdOrName || r.name === skillIdOrName),
  );
  const targetRow =
    userRow ??
    rows.find((r) => r.id === skillIdOrName || r.name === skillIdOrName);

  if (targetRow) {
    let parsedManifest: Record<string, unknown> = {};
    if (targetRow.manifest) {
      try {
        parsedManifest = JSON.parse(targetRow.manifest) as Record<string, unknown>;
      } catch {
        parsedManifest = {};
      }
    }

    let instructions =
      typeof parsedManifest.instructions === "string"
        ? parsedManifest.instructions
        : "";
    const skillPath =
      typeof parsedManifest.skillPath === "string" ? parsedManifest.skillPath : undefined;

    if (!instructions && skillPath && fs.existsSync(skillPath)) {
      try {
        const md = parseSkillMarkdown(fs.readFileSync(skillPath, "utf8"), targetRow.name);
        instructions = md.instructions;
      } catch {
        // Ignore read error
      }
    }

    if (!instructions && typeof parsedManifest.rawContent === "string") {
      instructions = parseSkillMarkdown(parsedManifest.rawContent, targetRow.name).instructions;
    }

    return {
      id: targetRow.id,
      name: targetRow.name,
      description: targetRow.description || targetRow.name,
      instructions: instructions || targetRow.description || "",
      allowedTools: Array.isArray(parsedManifest.allowedTools)
        ? parsedManifest.allowedTools.filter((v): v is string => typeof v === "string")
        : [],
      sourceUrl:
        typeof parsedManifest.sourceUrl === "string" ? parsedManifest.sourceUrl : undefined,
      scope: "db",
    };
  }

  const diskSkills = [...scanWorkspaceSkills(workspaceDir), ...scanUserDiskSkills(userId)];
  const matchedDisk = diskSkills.find(
    (s) => s.id === skillIdOrName || s.name === skillIdOrName,
  );
  if (matchedDisk) {
    return {
      id: matchedDisk.id,
      name: matchedDisk.name,
      description: matchedDisk.description,
      instructions: matchedDisk.instructions,
      allowedTools: matchedDisk.allowedTools,
      scope: matchedDisk.scope,
    };
  }

  const builtin = getBuiltinSkill(skillIdOrName);
  if (builtin) {
    const parsed = parseSkillMarkdown(builtin.skillMarkdown, builtin.name);
    return {
      id: builtin.id,
      name: builtin.name,
      description: builtin.description,
      instructions: parsed.instructions,
      allowedTools: parsed.allowedTools.length > 0 ? parsed.allowedTools : builtin.allowedTools,
      sourceUrl: builtin.sourceUrl,
      scope: "builtin",
    };
  }

  return null;
}

export { getBuiltinSkill, listBuiltinSkills };
