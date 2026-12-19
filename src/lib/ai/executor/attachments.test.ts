import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import AdmZip from "adm-zip";

const { findManyMock } = vi.hoisted(() => ({ findManyMock: vi.fn() }));
vi.mock("@/lib/db", () => ({
  db: { attachment: { findMany: findManyMock } },
}));

import {
  isInlineVisionImageType,
  resolveHistoryImages,
  formatAttachmentPreview,
  extractAttachmentPreviewAsync,
  MAX_ATTACHMENT_PREVIEW_CHARS,
  MAX_INLINE_IMAGE_BYTES,
  type ResolvedAttachment,
} from "./attachments";
import { bodyHasImageBlocks, isImageRejectionError } from "../provider-payloads";
import type { LoadedMessage } from "../executor";

describe("attachments soft handling", () => {
  let tmpDir: string;

  beforeEach(async () => {
    findManyMock.mockReset();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-att-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("only allows standard raster vision MIME types inline", () => {
    expect(isInlineVisionImageType("image/png")).toBe(true);
    expect(isInlineVisionImageType("image/jpeg")).toBe(true);
    expect(isInlineVisionImageType("image/jpg")).toBe(true);
    expect(isInlineVisionImageType("image/gif")).toBe(true);
    expect(isInlineVisionImageType("image/webp; charset=binary")).toBe(true);
    expect(isInlineVisionImageType("IMAGE/PNG")).toBe(true);

    expect(isInlineVisionImageType("image/svg+xml")).toBe(false);
    expect(isInlineVisionImageType("image/bmp")).toBe(false);
    expect(isInlineVisionImageType("image/tiff")).toBe(false);
    expect(isInlineVisionImageType("image/x-icon")).toBe(false);
    expect(isInlineVisionImageType("image/heic")).toBe(false);
  });

  it("resolveHistoryImages skips SVG/BMP, normalizes jpg->jpeg, and skips oversized files", async () => {
    const validPath = path.join(tmpDir, "photo.jpg");
    const svgPath = path.join(tmpDir, "icon.svg");
    const bigPath = path.join(tmpDir, "huge.png");
    await fs.writeFile(validPath, Buffer.from("fake-jpeg-bytes"));
    await fs.writeFile(svgPath, Buffer.from("<svg/>"));
    await fs.writeFile(bigPath, Buffer.alloc(MAX_INLINE_IMAGE_BYTES + 10));

    findManyMock.mockResolvedValue([
      { id: "att-jpg", type: "image/jpg", size: 15, path: validPath },
      { id: "att-svg", type: "image/svg+xml", size: 6, path: svgPath },
      { id: "att-big", type: "image/png", size: MAX_INLINE_IMAGE_BYTES + 10, path: bigPath },
    ]);

    const history = [
      {
        id: "m1",
        role: "user",
        content: "look",
        attachments: JSON.stringify([
          { id: "att-jpg", name: "photo.jpg", type: "image/jpg", size: 15 },
          { id: "att-svg", name: "icon.svg", type: "image/svg+xml", size: 6 },
          { id: "att-bmp", name: "old.bmp", type: "image/bmp", size: 100 },
          { id: "att-big", name: "huge.png", type: "image/png", size: MAX_INLINE_IMAGE_BYTES + 10 },
        ]),
      },
    ] as LoadedMessage[];

    const result = await resolveHistoryImages(history, "u1", "c1");
    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ["att-jpg", "att-big"] }, conversationId: "c1", userId: "u1" },
      }),
    );
    expect(Array.from(result.keys())).toEqual(["att-jpg"]);
    expect(result.get("att-jpg")?.mediaType).toBe("image/jpeg");
  });

  it("formatAttachmentPreview inlines SVG and expanded text types, and explains omitted images", () => {
    const svg = `<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>`;
    const svgPreview = formatAttachmentPreview(
      { id: "1", name: "dot.svg", type: "image/svg+xml", size: svg.length, path: "/x" },
      Buffer.from(svg),
    );
    expect(svgPreview).toContain("[File: \"dot.svg\"");
    expect(svgPreview).toContain(svg);

    const tomlPreview = formatAttachmentPreview(
      { id: "2", name: "Cargo.toml", type: "application/toml", size: 12, path: "/x" },
      Buffer.from("[package]\nname"),
    );
    expect(tomlPreview).toContain("[File: \"Cargo.toml\"");
    expect(tomlPreview).toContain("[package]");

    const fallbackTextPreview = formatAttachmentPreview(
      { id: "3", name: "schema.sql", type: "application/octet-stream", size: 18, path: "/x" },
      Buffer.from("SELECT * FROM app;"),
    );
    expect(fallbackTextPreview).toContain("SELECT * FROM app;");

    const bigText = Buffer.alloc(MAX_ATTACHMENT_PREVIEW_CHARS + 50, "a");
    const bigTextPreview = formatAttachmentPreview(
      { id: "4", name: "log.txt", type: "text/plain", size: bigText.length, path: "/x" },
      bigText,
    );
    expect(bigTextPreview).toContain("...[truncated]");

    const bmpPreview = formatAttachmentPreview(
      { id: "5", name: "scan.bmp", type: "image/bmp", size: 128, path: "/x" },
      Buffer.from("BM"),
    );
    expect(bmpPreview).toContain("not supported inline by vision APIs");

    const hugeImgPreview = formatAttachmentPreview(
      { id: "6", name: "raw.png", type: "image/png", size: MAX_INLINE_IMAGE_BYTES + 1, path: "/x" },
      Buffer.from("png"),
    );
    expect(hugeImgPreview).toContain("exceeds the 5.0 MB inline vision limit");

    const unreadable = formatAttachmentPreview(
      { id: "7", name: "gone.txt", type: "text/plain", size: 10, path: "/x" },
      null,
    );
    expect(unreadable).toContain("could not be read");
  });

  it("extractAttachmentPreviewAsync extracts docx text softly and falls back cleanly on corrupt docs", async () => {
    const docxPath = path.join(tmpDir, "notes.docx");
    const zip = new AdmZip();
    zip.addFile(
      "word/document.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><w:document><w:body><w:p><w:r><w:t>Hello from attachment</w:t></w:r></w:p></w:body></w:document>`,
      ),
    );
    zip.writeZip(docxPath);

    const docxAtt: ResolvedAttachment = {
      id: "d1",
      name: "notes.docx",
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      size: (await fs.stat(docxPath)).size,
      path: docxPath,
    };
    const docxPreview = await extractAttachmentPreviewAsync(docxAtt);
    expect(docxPreview).toContain('[Document: "notes.docx"');
    expect(docxPreview).toContain("Hello from attachment");

    const corruptPdfPath = path.join(tmpDir, "broken.pdf");
    await fs.writeFile(corruptPdfPath, Buffer.from("not a real pdf"));
    const pdfAtt: ResolvedAttachment = {
      id: "p1",
      name: "broken.pdf",
      type: "application/pdf",
      size: 14,
      path: corruptPdfPath,
    };
    const pdfPreview = await extractAttachmentPreviewAsync(pdfAtt);
    expect(pdfPreview).toContain("outside the workspace root");
    expect(pdfPreview).toContain("read_doc/office_inspect");
  });

  it("detects outgoing image blocks and image rejection errors", () => {
    expect(bodyHasImageBlocks([{ role: "user", content: "hi" }])).toBe(false);
    expect(
      bodyHasImageBlocks([{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }]),
    ).toBe(true);
    expect(
      bodyHasImageBlocks([{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }] }]),
    ).toBe(true);
    expect(bodyHasImageBlocks([{ role: "user", content: "hi", images: ["AA=="] }])).toBe(true);

    expect(isImageRejectionError(400, "Model does not support image inputs")).toBe(true);
    expect(isImageRejectionError(422, "Invalid media_type")).toBe(true);
    expect(isImageRejectionError(415, "bad")).toBe(true);
    expect(isImageRejectionError(413, "too large")).toBe(true);
    expect(isImageRejectionError(400, "tools are not supported by this model")).toBe(false);
    expect(isImageRejectionError(500, "image service unavailable")).toBe(false);
  });
});
