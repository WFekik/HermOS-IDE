import path from "node:path";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";

const execFileAsync = promisify(execFile);

export interface LibreOfficeConvertOptions {
  format?: "pdf" | "png";
  outputDir?: string;
  timeoutMs?: number;
}

export interface LibreOfficeConvertResult {
  available: boolean;
  ok: boolean;
  binaryPath?: string;
  outputFiles: string[];
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const AUTO_DETECT_CACHE_TTL_MS = 60_000;

let cachedAutoBinary: { path: string | null; expiresAt: number } | null = null;
let inflightAutoDetect: Promise<string | null> | null = null;

async function isExecutableFile(candidate: string): Promise<boolean> {
  if (!candidate) return false;
  try {
    const stat = await fs.stat(candidate);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function probeAutoLibreOfficeBinary(): Promise<string | null> {
  const staticCandidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
          "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe",
        ]
      : process.platform === "darwin"
        ? ["/Applications/LibreOffice.app/Contents/MacOS/soffice"]
        : ["/usr/bin/soffice", "/usr/local/bin/soffice", "/usr/bin/libreoffice"];

  const staticChecks = await Promise.all(staticCandidates.map((c) => isExecutableFile(c)));
  const firstStaticIdx = staticChecks.indexOf(true);
  if (firstStaticIdx >= 0) {
    return staticCandidates[firstStaticIdx];
  }

  const lookupCmd = process.platform === "win32" ? "where" : "which";
  const pathResults = await Promise.all(
    ["soffice", "libreoffice"].map(async (name) => {
      try {
        const { stdout } = await execFileAsync(lookupCmd, [name], {
          timeout: 2000,
          windowsHide: true,
        });
        const firstLine = stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find(Boolean);
        if (firstLine && (await isExecutableFile(firstLine))) {
          return firstLine;
        }
      } catch {
        // Binary not on PATH; continue probing.
      }
      return null;
    }),
  );

  return pathResults.find((p): p is string => p !== null) ?? null;
}

/**
 * Detects a locally installed LibreOffice (`soffice`) binary without throwing when absent.
 * Caches auto-discovery results for 60s to avoid repeated subprocess spawns.
 */
export async function detectLibreOfficeBinary(): Promise<string | null> {
  const envPath = process.env.LIBREOFFICE_PATH?.trim();
  if (envPath && (await isExecutableFile(envPath))) {
    return envPath;
  }

  const now = Date.now();
  if (cachedAutoBinary && now < cachedAutoBinary.expiresAt) {
    return cachedAutoBinary.path;
  }

  if (!inflightAutoDetect) {
    inflightAutoDetect = probeAutoLibreOfficeBinary()
      .then((found) => {
        cachedAutoBinary = { path: found, expiresAt: Date.now() + AUTO_DETECT_CACHE_TTL_MS };
        return found;
      })
      .finally(() => {
        inflightAutoDetect = null;
      });
  }

  return inflightAutoDetect;
}

/**
 * Converts/renders an Office file using local LibreOffice (`soffice`) if installed.
 * Never throws when LibreOffice is absent; returns `{ available: false, ok: false, outputFiles: [] }`.
 */
export async function convertOfficeWithLibreOffice(
  inputAbsPath: string,
  options: LibreOfficeConvertOptions = {},
): Promise<LibreOfficeConvertResult> {
  const binaryPath = await detectLibreOfficeBinary();
  if (!binaryPath) {
    return { available: false, ok: false, outputFiles: [] };
  }

  const format = options.format ?? "pdf";
  const timeoutMs = Math.max(2000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const outputDir = options.outputDir ?? path.dirname(inputAbsPath);
  await fs.mkdir(outputDir, { recursive: true });

  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-lo-profile-"));
  const profileUrl = `file:///${profileDir.replace(/\\/g, "/").replace(/^\/+/, "")}`;
  const baseName = path.basename(inputAbsPath, path.extname(inputAbsPath));

  try {
    await execFileAsync(
      binaryPath,
      [
        "--headless",
        "--norestore",
        "--nolockcheck",
        `-env:UserInstallation=${profileUrl}`,
        "--convert-to",
        format,
        "--outdir",
        outputDir,
        inputAbsPath,
      ],
      { timeout: timeoutMs, windowsHide: true },
    );

    const entries = await fs.readdir(outputDir).catch(() => []);
    const extSuffix = `.${format.toLowerCase()}`;
    const outputFiles = entries
      .filter((name) => {
        const low = name.toLowerCase();
        return low.endsWith(extSuffix) && name.startsWith(baseName);
      })
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((name) => path.join(outputDir, name));

    return {
      available: true,
      ok: outputFiles.length > 0,
      binaryPath,
      outputFiles,
      ...(outputFiles.length === 0 ? { error: `LibreOffice produced no ${format} output.` } : {}),
    };
  } catch (err) {
    return {
      available: true,
      ok: false,
      binaryPath,
      outputFiles: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await fs.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
