import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { convertOfficeWithLibreOffice } from "./libreoffice";

const execFileAsync = promisify(execFile);

const MAX_DIMENSION_PX = 2400;
const CONVERT_TIMEOUT_MS = 10_000;
const MAX_CONCURRENT_CONVERSIONS = 2;

let activeConversions = 0;
const conversionWaiters: Array<() => void> = [];

async function withConversionSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeConversions >= MAX_CONCURRENT_CONVERSIONS) {
    await new Promise<void>((resolve) => conversionWaiters.push(resolve));
  }
  activeConversions++;
  try {
    return await fn();
  } finally {
    activeConversions--;
    conversionWaiters.shift()?.();
  }
}

export function detectImageMimeFromMagic(buf: Buffer): string | null {
  if (buf.length < 4) return null;
  // PNG: 89 50 4E 47
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF: 47 49 46 38
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return "image/bmp";
  }
  // TIFF: II*\0 or MM\0*
  if (
    (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
    (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)
  ) {
    return "image/tiff";
  }
  // WMF placeable: D7 CD C6 9A
  if (buf[0] === 0xd7 && buf[1] === 0xcd && buf[2] === 0xc6 && buf[3] === 0x9a) {
    return "image/x-wmf";
  }
  // WMF standard header: 01 00 09 00 or 02 00 09 00
  if (
    (buf[0] === 0x01 || buf[0] === 0x02) &&
    buf[1] === 0x00 &&
    buf[2] === 0x09 &&
    buf[3] === 0x00
  ) {
    return "image/x-wmf";
  }
  // EMF: record type 1 (uint32 LE) and signature " EMF" at offset 40
  if (
    buf.length >= 44 &&
    buf[0] === 0x01 &&
    buf[1] === 0x00 &&
    buf[2] === 0x00 &&
    buf[3] === 0x00 &&
    buf.subarray(40, 44).toString("ascii") === " EMF"
  ) {
    return "image/x-emf";
  }
  return null;
}

const BROWSER_NATIVE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
]);

export function isBrowserNativeImageMime(mime: string | null | undefined): boolean {
  return Boolean(mime && BROWSER_NATIVE_IMAGE_MIMES.has(mime.toLowerCase()));
}

function extForImageMime(mime: string): string {
  const lower = mime.toLowerCase();
  if (lower.includes("emf")) return ".emf";
  if (lower.includes("wmf")) return ".wmf";
  if (lower.includes("tiff") || lower.includes("tif")) return ".tiff";
  if (lower.includes("bmp")) return ".bmp";
  return ".bin";
}

function isPngBuffer(buf: Buffer): boolean {
  return (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  );
}

/**
 * Converts EMF/WMF/TIFF Office media to a crisp PNG buffer.
 * Returns the original bytes unchanged when magic bytes already identify a browser-native raster.
 * Uses built-in Windows GDI+ (System.Drawing) with LibreOffice as cross-platform fallback.
 */
export async function convertUnsupportedImageToPng(
  buf: Buffer,
  mimeHint?: string,
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  const detected = detectImageMimeFromMagic(buf);
  if (detected && isBrowserNativeImageMime(detected)) {
    return { buffer: buf, mimeType: detected };
  }

  const effectiveMime = (detected ?? mimeHint ?? "").toLowerCase();
  if (
    !effectiveMime.includes("emf") &&
    !effectiveMime.includes("wmf") &&
    !effectiveMime.includes("tiff") &&
    !effectiveMime.includes("tif")
  ) {
    return null;
  }

  return withConversionSlot(async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-img-conv-"));
    const inputPath = path.join(tempDir, `input${extForImageMime(effectiveMime)}`);
    const outputPath = path.join(tempDir, "output.png");

    try {
      await fs.writeFile(inputPath, buf);

      if (process.platform === "win32") {
        // Pass paths via environment variables to avoid shell quoting issues.
        const psScript = [
          "$ErrorActionPreference = 'Stop'",
          "Add-Type -AssemblyName System.Drawing",
          "$img = [System.Drawing.Image]::FromFile($env:HERMOS_IMG_IN)",
          "try {",
          "  $w = [Math]::Max(1, $img.Width)",
          "  $h = [Math]::Max(1, $img.Height)",
          `  $maxDim = ${MAX_DIMENSION_PX}`,
          "  if ($w -gt $maxDim -or $h -gt $maxDim) {",
          "    $scale = [Math]::Min($maxDim / $w, $maxDim / $h)",
          "    $w = [Math]::Max(1, [int][Math]::Round($w * $scale))",
          "    $h = [Math]::Max(1, [int][Math]::Round($h * $scale))",
          "  }",
          "  $bmp = New-Object System.Drawing.Bitmap($w, $h)",
          "  try {",
          "    $g = [System.Drawing.Graphics]::FromImage($bmp)",
          "    try {",
          "      $g.Clear([System.Drawing.Color]::White)",
          "      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic",
          "      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality",
          "      $g.DrawImage($img, 0, 0, $w, $h)",
          "    } finally { $g.Dispose() }",
          "    $bmp.Save($env:HERMOS_IMG_OUT, [System.Drawing.Imaging.ImageFormat]::Png)",
          "  } finally { $bmp.Dispose() }",
          "} finally { $img.Dispose() }",
        ].join("; ");

        try {
          await execFileAsync(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-Command", psScript],
            {
              timeout: CONVERT_TIMEOUT_MS,
              windowsHide: true,
              env: {
                ...process.env,
                HERMOS_IMG_IN: inputPath,
                HERMOS_IMG_OUT: outputPath,
              },
            },
          );
          const png = await fs.readFile(outputPath).catch(() => null);
          if (png && isPngBuffer(png)) {
            return { buffer: png, mimeType: "image/png" };
          }
        } catch {
          // Fall through to LibreOffice fallback when installed.
        }
      }

      const loRes = await convertOfficeWithLibreOffice(inputPath, {
        format: "png",
        outputDir: tempDir,
        timeoutMs: CONVERT_TIMEOUT_MS,
      });
      if (loRes.ok && loRes.outputFiles.length > 0) {
        const png = await fs.readFile(loRes.outputFiles[0]).catch(() => null);
        if (png && isPngBuffer(png)) {
          return { buffer: png, mimeType: "image/png" };
        }
      }

      return null;
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}
