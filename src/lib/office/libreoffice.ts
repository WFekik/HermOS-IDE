import path from "node:path";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import { inferRasterDimensionsPx } from "./xml-utils";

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

export type PdfRasterizerKind = "pdftoppm" | "pdftocairo" | "pymupdf" | "gs";

export interface OfficeToolchainInfo {
  libreOfficePath: string | null;
  pdfRasterizer: PdfRasterizerKind | null;
  pdfRasterizerPath: string | null;
  pythonCommand: string | null;
  pythonArgsPrefix: string[];
  pythonPackages: {
    docx: boolean;
    openpyxl: boolean;
    pptx: boolean;
    pymupdf: boolean;
  };
}

export interface RenderOfficePagesOptions {
  outputDir?: string;
  pageRange?: string;
  maxPages?: number;
  dpi?: number;
  timeoutMs?: number;
}

export interface RenderedOfficePage {
  pageNumber: number;
  imagePath: string;
  widthPx?: number;
  heightPx?: number;
  sizeBytes: number;
}

export interface RenderOfficePagesResult {
  ok: boolean;
  method: PdfRasterizerKind | "libreoffice-png" | "none";
  libreOfficeAvailable: boolean;
  pdfRasterizerAvailable: boolean;
  totalPagesHint?: number;
  pages: RenderedOfficePage[];
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const AUTO_DETECT_CACHE_TTL_MS = 60_000;
const DEFAULT_RENDER_DPI = 144;
const DEFAULT_MAX_RENDER_PAGES = 5;

let cachedAutoBinary: { path: string | null; expiresAt: number } | null = null;
let inflightAutoDetect: Promise<string | null> | null = null;

let cachedToolchain: { info: OfficeToolchainInfo; expiresAt: number } | null = null;
let inflightToolchainDetect: Promise<OfficeToolchainInfo> | null = null;

async function isExecutableFile(candidate: string): Promise<boolean> {
  if (!candidate) return false;
  try {
    const stat = await fs.stat(candidate);
    return stat.isFile();
  } catch {
    return false;
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function findBinaryOnPath(names: string[]): Promise<string | null> {
  const lookupCmd = process.platform === "win32" ? "where" : "which";
  const checks = await Promise.all(
    names.map(async (name) => {
      try {
        const { stdout } = await execFileAsync(lookupCmd, [name], {
          timeout: 2000,
          windowsHide: true,
        });
        const firstLine = stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find(Boolean);
        return firstLine && (await isExecutableFile(firstLine)) ? firstLine : null;
      } catch {
        return null;
      }
    }),
  );
  return checks.find((p): p is string => p !== null) ?? null;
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

  return findBinaryOnPath(["soffice", "libreoffice"]);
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

async function probePythonAndPackages(): Promise<{
  pythonCommand: string | null;
  pythonArgsPrefix: string[];
  pythonPackages: OfficeToolchainInfo["pythonPackages"];
}> {
  const emptyPkgs = { docx: false, openpyxl: false, pptx: false, pymupdf: false };
  const candidates: Array<{ cmd: string; prefix: string[] }> =
    process.platform === "win32"
      ? [
          { cmd: "python", prefix: [] },
          { cmd: "py", prefix: ["-3"] },
          { cmd: "python3", prefix: [] },
        ]
      : [
          { cmd: "python3", prefix: [] },
          { cmd: "python", prefix: [] },
        ];

  const probeScript =
    "import importlib.util,json;mods={'docx':'docx','openpyxl':'openpyxl','pptx':'pptx','pymupdf':'fitz'};" +
    "print(json.dumps({k:importlib.util.find_spec(v) is not None for k,v in mods.items()}))";

  for (const cand of candidates) {
    try {
      const { stdout } = await execFileAsync(cand.cmd, [...cand.prefix, "-c", probeScript], {
        timeout: 3000,
        windowsHide: true,
      });
      const parsed = JSON.parse(stdout.trim()) as Partial<OfficeToolchainInfo["pythonPackages"]>;
      return {
        pythonCommand: cand.cmd,
        pythonArgsPrefix: cand.prefix,
        pythonPackages: {
          docx: Boolean(parsed.docx),
          openpyxl: Boolean(parsed.openpyxl),
          pptx: Boolean(parsed.pptx),
          pymupdf: Boolean(parsed.pymupdf),
        },
      };
    } catch {
      // Candidate unavailable or failed; probe next.
    }
  }
  return { pythonCommand: null, pythonArgsPrefix: [], pythonPackages: emptyPkgs };
}

async function probeOfficeToolchain(): Promise<OfficeToolchainInfo> {
  const [libreOfficePath, pdftoppmPath, pdftocairoPath, gsPath, pyInfo] = await Promise.all([
    detectLibreOfficeBinary(),
    findBinaryOnPath(["pdftoppm"]),
    findBinaryOnPath(["pdftocairo"]),
    findBinaryOnPath(process.platform === "win32" ? ["gswin64c", "gswin32c", "gs"] : ["gs"]),
    probePythonAndPackages(),
  ]);

  let pdfRasterizer: PdfRasterizerKind | null = null;
  let pdfRasterizerPath: string | null = null;
  if (pdftoppmPath) {
    pdfRasterizer = "pdftoppm";
    pdfRasterizerPath = pdftoppmPath;
  } else if (pdftocairoPath) {
    pdfRasterizer = "pdftocairo";
    pdfRasterizerPath = pdftocairoPath;
  } else if (pyInfo.pythonCommand && pyInfo.pythonPackages.pymupdf) {
    pdfRasterizer = "pymupdf";
    pdfRasterizerPath = pyInfo.pythonCommand;
  } else if (gsPath) {
    pdfRasterizer = "gs";
    pdfRasterizerPath = gsPath;
  }

  return {
    libreOfficePath,
    pdfRasterizer,
    pdfRasterizerPath,
    pythonCommand: pyInfo.pythonCommand,
    pythonArgsPrefix: pyInfo.pythonArgsPrefix,
    pythonPackages: pyInfo.pythonPackages,
  };
}

/**
 * Detects local Office tools (LibreOffice, PDF-to-PNG rasterizers, Python & libraries)
 * with a 60s TTL cache so inspection/tools know what is available without repeated spawns.
 */
export async function detectOfficeToolchain(): Promise<OfficeToolchainInfo> {
  const envLo = process.env.LIBREOFFICE_PATH?.trim();
  const now = Date.now();
  if (cachedToolchain && now < cachedToolchain.expiresAt && !envLo) {
    return cachedToolchain.info;
  }

  if (!inflightToolchainDetect) {
    inflightToolchainDetect = probeOfficeToolchain()
      .then((info) => {
        if (!envLo) {
          cachedToolchain = { info, expiresAt: Date.now() + AUTO_DETECT_CACHE_TTL_MS };
        }
        return info;
      })
      .finally(() => {
        inflightToolchainDetect = null;
      });
  }

  return inflightToolchainDetect;
}

/**
 * Converts/renders an Office file using local LibreOffice (`soffice`) if installed.
 * Stages conversion in an isolated temp folder so unrelated files in `outputDir` never collide.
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
  const stagingDir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-lo-out-"));
  const profileUrl = `file:///${profileDir.replace(/\\/g, "/").replace(/^\/+/, "")}`;
  const baseName = path.basename(inputAbsPath, path.extname(inputAbsPath));
  const extSuffix = `.${format.toLowerCase()}`;
  const expectedRe = new RegExp(`^${escapeRegExp(baseName)}(?:-\\d+)?${escapeRegExp(extSuffix)}$`, "i");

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
        stagingDir,
        inputAbsPath,
      ],
      { timeout: timeoutMs, windowsHide: true },
    );

    const entries = await fs.readdir(stagingDir).catch(() => []);
    const matched = entries
      .filter((name) => expectedRe.test(name) || name.toLowerCase().endsWith(extSuffix))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

    const outputFiles = await Promise.all(
      matched.map(async (name) => {
        const src = path.join(stagingDir, name);
        const dst = path.join(outputDir, name);
        await fs.copyFile(src, dst);
        return dst;
      }),
    );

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
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function parseRenderPageRange(
  raw: string | undefined,
  maxPages: number,
): { start: number; end: number } {
  const safeMax = Math.max(1, Math.min(20, maxPages));
  if (!raw) return { start: 1, end: safeMax };
  const m = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(raw);
  if (!m) return { start: 1, end: safeMax };
  const start = Math.max(1, Number(m[1]));
  const rawEnd = m[2] ? Number(m[2]) : start;
  const end = Math.max(start, Math.min(start + safeMax - 1, rawEnd));
  return { start, end };
}

async function collectRenderedPngMetadata(
  pngPaths: string[],
  startPage: number,
): Promise<RenderedOfficePage[]> {
  const results = await Promise.all(
    pngPaths.map(async (imgPath, i): Promise<RenderedOfficePage | null> => {
      const stat = await fs.stat(imgPath).catch(() => null);
      if (!stat || !stat.isFile() || stat.size === 0) return null;
      const head = Buffer.alloc(Math.min(4096, stat.size));
      try {
        const fh = await fs.open(imgPath, "r");
        try {
          await fh.read(head, 0, head.length, 0);
        } finally {
          await fh.close();
        }
      } catch {
        /* ignore header read failure */
      }
      const dims = inferRasterDimensionsPx(head, ".png");
      const pageMatch = /-(\d+)\.png$/i.exec(path.basename(imgPath));
      const pageNumber = pageMatch ? Number(pageMatch[1]) : startPage + i;
      return {
        pageNumber,
        imagePath: imgPath,
        widthPx: dims.width,
        heightPx: dims.height,
        sizeBytes: stat.size,
      };
    }),
  );
  return results
    .filter((p): p is RenderedOfficePage => p !== null)
    .sort((a, b) => a.pageNumber - b.pageNumber);
}

/**
 * Renders DOCX, PPTX, XLSX/CSV, or PDF pages/slides into PNG images for visual inspection.
 * Pipeline: non-PDF -> LibreOffice PDF -> local PDF rasterizer (`pdftoppm` / `pdftocairo` / `pymupdf` / `gs`),
 * falling back to LibreOffice single-page PNG when no PDF rasterizer is installed.
 */
export async function renderOfficePagesToPng(
  inputAbsPath: string,
  options: RenderOfficePagesOptions = {},
): Promise<RenderOfficePagesResult> {
  const ext = path.extname(inputAbsPath).toLowerCase();
  const maxPages = Math.max(1, Math.min(20, options.maxPages ?? DEFAULT_MAX_RENDER_PAGES));
  const dpi = Math.max(72, Math.min(300, options.dpi ?? DEFAULT_RENDER_DPI));
  const timeoutMs = Math.max(2000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const { start, end } = parseRenderPageRange(options.pageRange, maxPages);

  const toolchain = await detectOfficeToolchain();
  const libreOfficeAvailable = Boolean(toolchain.libreOfficePath);
  const pdfRasterizerAvailable = Boolean(toolchain.pdfRasterizer);

  const outputDir =
    options.outputDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), "hermos-office-pages-")));
  await fs.mkdir(outputDir, { recursive: true });

  const tempWorkDir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-office-render-"));
  try {
    let pdfPath: string | null = null;
    if (ext === ".pdf") {
      pdfPath = inputAbsPath;
    } else {
      if (!toolchain.libreOfficePath) {
        return {
          ok: false,
          method: "none",
          libreOfficeAvailable: false,
          pdfRasterizerAvailable,
          pages: [],
          error: "LibreOffice (soffice) is not installed; visual page rendering unavailable.",
        };
      }
      if (!toolchain.pdfRasterizer) {
        // Fallback: LibreOffice direct PNG export (typically exports page/slide 1)
        const pngConv = await convertOfficeWithLibreOffice(inputAbsPath, {
          format: "png",
          outputDir,
          timeoutMs,
        });
        const pages = await collectRenderedPngMetadata(pngConv.outputFiles, 1);
        return {
          ok: pages.length > 0,
          method: pages.length > 0 ? "libreoffice-png" : "none",
          libreOfficeAvailable: true,
          pdfRasterizerAvailable: false,
          pages,
          ...(pages.length === 0 ? { error: pngConv.error ?? "No PNG output produced." } : {}),
        };
      }
      const pdfConv = await convertOfficeWithLibreOffice(inputAbsPath, {
        format: "pdf",
        outputDir: tempWorkDir,
        timeoutMs,
      });
      if (!pdfConv.ok || pdfConv.outputFiles.length === 0) {
        return {
          ok: false,
          method: "none",
          libreOfficeAvailable: true,
          pdfRasterizerAvailable,
          pages: [],
          error: pdfConv.error ?? "LibreOffice failed to convert document to PDF.",
        };
      }
      pdfPath = pdfConv.outputFiles[0];
    }

    if (!toolchain.pdfRasterizer || !toolchain.pdfRasterizerPath) {
      return {
        ok: false,
        method: "none",
        libreOfficeAvailable,
        pdfRasterizerAvailable: false,
        pages: [],
        error: "No PDF-to-PNG rasterizer found (install poppler/pdftoppm, pymupdf, or ghostscript).",
      };
    }

    const prefix = path.join(outputDir, "page");
    let totalPagesHint: number | undefined;

    if (toolchain.pdfRasterizer === "pdftoppm" || toolchain.pdfRasterizer === "pdftocairo") {
      await execFileAsync(
        toolchain.pdfRasterizerPath,
        ["-png", "-r", String(dpi), "-f", String(start), "-l", String(end), pdfPath, prefix],
        { timeout: timeoutMs, windowsHide: true },
      );
    } else if (toolchain.pdfRasterizer === "pymupdf" && toolchain.pythonCommand) {
      const pyScript = [
        "import json, sys, fitz",
        "pdf_path, out_prefix, start_p, end_p, dpi = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5])",
        "doc = fitz.open(pdf_path)",
        "total = len(doc)",
        "s = max(1, start_p)",
        "e = min(total, max(s, end_p))",
        "files = []",
        "for pno in range(s, e + 1):",
        "    pix = doc[pno - 1].get_pixmap(dpi=dpi)",
        "    out_file = f'{out_prefix}-{pno:03d}.png'",
        "    pix.save(out_file)",
        "    files.append(out_file)",
        "print(json.dumps({'totalPages': total, 'files': files}))",
      ].join("\n");
      const { stdout } = await execFileAsync(
        toolchain.pythonCommand,
        [...toolchain.pythonArgsPrefix, "-c", pyScript, pdfPath, prefix, String(start), String(end), String(dpi)],
        { timeout: timeoutMs, windowsHide: true },
      );
      try {
        const parsed = JSON.parse(stdout.trim()) as { totalPages?: number };
        if (typeof parsed.totalPages === "number") totalPagesHint = parsed.totalPages;
      } catch {
        /* ignore non-json stdout */
      }
    } else if (toolchain.pdfRasterizer === "gs") {
      await execFileAsync(
        toolchain.pdfRasterizerPath,
        [
          "-dSAFER",
          "-dBATCH",
          "-dNOPAUSE",
          "-sDEVICE=png16m",
          `-r${dpi}`,
          `-dFirstPage=${start}`,
          `-dLastPage=${end}`,
          `-sOutputFile=${prefix}-%03d.png`,
          pdfPath,
        ],
        { timeout: timeoutMs, windowsHide: true },
      );
    }

    const entries = await fs.readdir(outputDir).catch(() => []);
    const pngPaths = entries
      .filter((n) => /^page(?:-\d+)?\.png$/i.test(n))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((n) => path.join(outputDir, n));

    const pages = await collectRenderedPngMetadata(pngPaths, start);
    return {
      ok: pages.length > 0,
      method: pages.length > 0 ? toolchain.pdfRasterizer : "none",
      libreOfficeAvailable,
      pdfRasterizerAvailable: true,
      ...(totalPagesHint !== undefined ? { totalPagesHint } : {}),
      pages,
      ...(pages.length === 0 ? { error: "PDF rasterizer produced no PNG pages." } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      method: "none",
      libreOfficeAvailable,
      pdfRasterizerAvailable,
      pages: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await fs.rm(tempWorkDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
