import { describe, expect, it } from "vitest";
import {
  convertUnsupportedImageToPng,
  detectImageMimeFromMagic,
  isBrowserNativeImageMime,
} from "./image-convert";

describe("image-convert", () => {
  it("detects PNG, JPEG, GIF, WebP, TIFF, WMF, and EMF magic bytes", () => {
    expect(detectImageMimeFromMagic(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))).toBe("image/png");
    expect(detectImageMimeFromMagic(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(detectImageMimeFromMagic(Buffer.from("GIF89a", "ascii"))).toBe("image/gif");
    expect(detectImageMimeFromMagic(Buffer.from("RIFF1234WEBP", "ascii"))).toBe("image/webp");
    expect(detectImageMimeFromMagic(Buffer.from([0x49, 0x49, 0x2a, 0x00]))).toBe("image/tiff");
    expect(detectImageMimeFromMagic(Buffer.from([0xd7, 0xcd, 0xc6, 0x9a]))).toBe("image/x-wmf");

    const emf = Buffer.alloc(44);
    emf[0] = 0x01;
    emf.write(" EMF", 40, "ascii");
    expect(detectImageMimeFromMagic(emf)).toBe("image/x-emf");

    expect(isBrowserNativeImageMime("image/png")).toBe(true);
    expect(isBrowserNativeImageMime("image/x-emf")).toBe(false);
    expect(isBrowserNativeImageMime("image/tiff")).toBe(false);
  });

  it("re-labels misnamed browser-native PNG bytes without spawning a converter", async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const res = await convertUnsupportedImageToPng(pngBytes, "image/x-emf");
    expect(res).toEqual({ buffer: pngBytes, mimeType: "image/png" });
  });
});
