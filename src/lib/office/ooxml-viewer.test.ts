import { describe, it, expect, afterEach, vi } from "vitest";
import AdmZip from "adm-zip";
import os from "os";
import path from "path";
import fs from "fs/promises";
import {
  parseDocxBuffer,
  parsePptxBuffer,
  parseOfficeRealView,
  extractOfficeText,
  editDocxDocument,
  editPptxDeck,
  editXlsxWorkbook,
  cloneOfficeTemplate,
  summarizeOfficeRealView,
  convertOfficeWithLibreOffice,
  detectLibreOfficeBinary,
} from "./ooxml-viewer";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

describe("ooxml-viewer", () => {
  it("parses real .docx formatting, lists, tables, hyperlinks, and safe embedded images while blocking SVG", () => {
    const zip = new AdmZip();

    zip.addFile(
      "docProps/core.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
        <cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
          <dc:title>Quarterly Engineering Review</dc:title>
          <dc:creator>Alice Engineer</dc:creator>
        </cp:coreProperties>`,
      ),
    );

    zip.addFile(
      "word/styles.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
        <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:style w:type="paragraph" w:styleId="Heading1">
            <w:name w:val="heading 1"/>
            <w:rPr><w:b/><w:sz w:val="36"/><w:color w:val="1D4ED8"/></w:rPr>
          </w:style>
        </w:styles>`,
      ),
    );

    zip.addFile(
      "word/numbering.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
        <w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:abstractNum w:abstractNumId="10">
            <w:lvl w:ilvl="0">
              <w:start w:val="1"/>
              <w:numFmt w:val="decimal"/>
              <w:lvlText w:val="%1."/>
            </w:lvl>
          </w:abstractNum>
          <w:num w:numId="1">
            <w:abstractNumId w:val="10"/>
          </w:num>
        </w:numbering>`,
      ),
    );

    zip.addFile(
      "word/_rels/document.xml.rels",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/logo.png"/>
          <Relationship Id="rSvg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/evil.svg"/>
          <Relationship Id="rLink1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/docs" TargetMode="External"/>
          <Relationship Id="rBadLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(1)" TargetMode="External"/>
        </Relationships>`,
      ),
    );

    zip.addFile("word/media/logo.png", PNG_1X1);
    zip.addFile(
      "word/media/evil.svg",
      Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`),
    );

    zip.addFile(
      "word/document.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
                    xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
                    xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
                    xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
          <w:body>
            <w:p>
              <w:pPr><w:pStyle w:val="Heading1"/><w:jc w:val="center"/></w:pPr>
              <w:r><w:t>Executive Summary &amp; Architecture</w:t></w:r>
            </w:p>
            <w:p>
              <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
              <w:r><w:rPr><w:b/><w:i/><w:u w:val="single"/><w:highlight w:val="yellow"/></w:rPr><w:t>First Item</w:t></w:r>
              <w:hyperlink r:id="rLink1"><w:r><w:t xml:space="preserve"> Docs</w:t></w:r></w:hyperlink>
              <w:hyperlink r:id="rBadLink"><w:r><w:t xml:space="preserve"> Unsafe</w:t></w:r></w:hyperlink>
            </w:p>
            <w:p>
              <w:r>
                <w:drawing>
                  <wp:inline>
                    <wp:extent cx="952500" cy="476250"/>
                    <wp:docPr id="1" name="Logo" descr="Company Logo"/>
                    <a:blip r:embed="rImg1"/>
                  </wp:inline>
                </w:drawing>
              </w:r>
              <w:r>
                <w:drawing>
                  <wp:inline>
                    <a:blip r:embed="rSvg1"/>
                  </wp:inline>
                </w:drawing>
              </w:r>
            </w:p>
            <w:tbl>
              <w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="6000"/></w:tblGrid>
              <w:tr>
                <w:trPr><w:tblHeader/></w:trPr>
                <w:tc><w:tcPr><w:shd w:fill="E2E8F0"/></w:tcPr><w:p><w:r><w:t>Metric</w:t></w:r></w:p></w:tc>
                <w:tc><w:p><w:r><w:t>Value</w:t></w:r></w:p></w:tc>
              </w:tr>
              <w:tr>
                <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>Latency</w:t></w:r></w:p></w:tc>
                <w:tc><w:p><w:r><w:t>12ms</w:t></w:r></w:p></w:tc>
              </w:tr>
              <w:tr>
                <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p><w:r><w:t></w:t></w:r></w:p></w:tc>
                <w:tc><w:p><w:r><w:t>18ms p99</w:t></w:r></w:p></w:tc>
              </w:tr>
            </w:tbl>
            <w:sectPr>
              <w:pgSz w:w="11906" w:h="16838"/>
              <w:pgMar w:top="1440" w:right="1080" w:bottom="1440" w:left="1080"/>
            </w:sectPr>
          </w:body>
        </w:document>`,
      ),
    );

    const parsed = parseDocxBuffer(zip.toBuffer());
    expect(parsed.kind).toBe("docx");
    expect(parsed.title).toBe("Quarterly Engineering Review");
    expect(parsed.author).toBe("Alice Engineer");
    expect(parsed.pageSetup.widthPt).toBeCloseTo(595.3, 1);
    expect(parsed.pageSetup.marginLeftPt).toBe(54);
    expect(parsed.mediaCount).toBe(1); // PNG loaded, SVG skipped!

    const h1 = parsed.blocks[0];
    expect(h1.kind).toBe("paragraph");
    if (h1.kind === "paragraph") {
      expect(h1.headingLevel).toBe(1);
      expect(h1.align).toBe("center");
      expect(h1.runs[0]).toMatchObject({
        kind: "text",
        text: "Executive Summary & Architecture",
        style: { bold: true, fontSizePt: 18, color: "#1D4ED8" },
      });
    }

    const listP = parsed.blocks[1];
    if (listP.kind === "paragraph") {
      expect(listP.listMarker).toBe("1.");
      expect(listP.isOrdered).toBe(true);
      expect(listP.runs[0]).toMatchObject({
        kind: "text",
        text: "First Item",
        style: { bold: true, italic: true, underline: true, highlight: "#fef08a" },
      });
      expect(listP.runs[1]).toMatchObject({
        kind: "text",
        text: " Docs",
        style: { href: "https://example.com/docs" },
      });
      // javascript: href stripped
      expect(listP.runs[2]).toMatchObject({
        kind: "text",
        text: " Unsafe",
      });
      if (listP.runs[2].kind === "text") {
        expect(listP.runs[2].style?.href).toBeUndefined();
      }
    }

    const imgP = parsed.blocks[2];
    if (imgP.kind === "paragraph") {
      expect(imgP.runs).toHaveLength(1);
      expect(imgP.runs[0]).toMatchObject({
        kind: "image",
        image: {
          alt: "Company Logo",
          widthPx: 100,
          heightPx: 50,
        },
      });
      if (imgP.runs[0].kind === "image") {
        expect(imgP.runs[0].image.dataUri.startsWith("data:image/png;base64,")).toBe(true);
      }
    }

    const tbl = parsed.blocks[3];
    expect(tbl.kind).toBe("table");
    if (tbl.kind === "table") {
      expect(tbl.colWidthsPct).toEqual([33.3, 66.7]);
      expect(tbl.rows[0].isHeader).toBe(true);
      expect(tbl.rows[0].cells[0].backgroundColor).toBe("#E2E8F0");
      expect(tbl.rows[1].cells[0].rowSpan).toBe(2);
      expect(tbl.rows[2].cells).toHaveLength(1); // merged cell omitted
    }
  });

  it("parses real .pptx slides in presentation order with exact aspect ratio, theme colors, geometry, images, tables, and notes", () => {
    const zip = new AdmZip();

    zip.addFile(
      "ppt/theme/theme1.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
        <a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
          <a:themeElements>
            <a:clrScheme name="HermOS">
              <a:dk1><a:srgbClr val="0F172A"/></a:dk1>
              <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
              <a:accent1><a:srgbClr val="2563EB"/></a:accent1>
            </a:clrScheme>
          </a:themeElements>
        </a:theme>`,
      ),
    );

    zip.addFile(
      "ppt/presentation.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
        <p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <p:sldIdLst>
            <p:sldId id="256" r:id="rSlide2"/>
            <p:sldId id="257" r:id="rSlide1"/>
          </p:sldIdLst>
          <p:sldSz cx="12192000" cy="6858000"/>
        </p:presentation>`,
      ),
    );

    zip.addFile(
      "ppt/_rels/presentation.xml.rels",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rSlide1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
          <Relationship Id="rSlide2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
        </Relationships>`,
      ),
    );

    zip.addFile("ppt/media/chart.png", PNG_1X1);

    zip.addFile(
      "ppt/slides/_rels/slide2.xml.rels",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rPic1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/chart.png"/>
          <Relationship Id="rNotes1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
        </Relationships>`,
      ),
    );

    zip.addFile(
      "ppt/notesSlides/notesSlide1.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
        <p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
          <p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Explain Q4 growth driver</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
        </p:notes>`,
      ),
    );

    zip.addFile(
      "ppt/slides/slide2.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
        <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
               xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
               xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <p:cSld>
            <p:bg><p:bgPr><a:solidFill><a:srgbClr val="F8FAFC"/></a:solidFill></p:bgPr></p:bg>
            <p:spTree>
              <p:sp>
                <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
                <p:spPr>
                  <a:xfrm><a:off x="609600" y="342900"/><a:ext cx="10972800" cy="685800"/></a:xfrm>
                  <a:prstGeom prst="roundRect"/>
                  <a:solidFill><a:schemeClr val="accent1"/></a:solidFill>
                </p:spPr>
                <p:txBody>
                  <a:bodyPr anchor="ctr"/>
                  <a:p><a:pPr algn="ctr"/><a:r><a:rPr b="1" sz="3200"><a:solidFill><a:schemeClr val="lt1"/></a:solidFill></a:rPr><a:t>Slide Ordered First</a:t></a:r></a:p>
                </p:txBody>
              </p:sp>
              <p:pic>
                <p:nvPicPr><p:cNvPr id="3" name="Chart" descr="Revenue Chart"/><p:nvPr/></p:nvPicPr>
                <p:blipFill><a:blip r:embed="rPic1"/></p:blipFill>
                <p:spPr><a:xfrm><a:off x="6096000" y="1371600"/><a:ext cx="3048000" cy="1714500"/></a:xfrm></p:spPr>
              </p:pic>
              <p:graphicFrame>
                <p:xfrm><a:off x="609600" y="1371600"/><a:ext cx="4876800" cy="1371600"/></p:xfrm>
                <a:graphic><a:graphicData><a:tbl>
                  <a:tblGrid><a:gridCol w="2000000"/><a:gridCol w="2000000"/></a:tblGrid>
                  <a:tr><a:tc><a:txBody><a:p><a:r><a:t>Region</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>ARR</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
                </a:tbl></a:graphicData></a:graphic>
              </p:graphicFrame>
            </p:spTree>
          </p:cSld>
        </p:sld>`,
      ),
    );

    zip.addFile(
      "ppt/slides/slide1.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
        <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
          <p:cSld><p:spTree>
            <p:sp>
              <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="685800"/></a:xfrm></p:spPr>
              <p:txBody><a:p><a:r><a:t>Second Slide</a:t></a:r></a:p></p:txBody>
            </p:sp>
          </p:spTree></p:cSld>
        </p:sld>`,
      ),
    );

    const parsed = parsePptxBuffer(zip.toBuffer());
    expect(parsed.kind).toBe("pptx");
    expect(parsed.slideWidthPx).toBe(1280);
    expect(parsed.slideHeightPx).toBe(720);
    expect(parsed.aspectRatio).toBeCloseTo(16 / 9, 3);
    expect(parsed.slides).toHaveLength(2);
    expect(parsed.mediaCount).toBe(1);

    const firstSlide = parsed.slides[0];
    expect(firstSlide.backgroundColor).toBe("#F8FAFC");
    expect(firstSlide.notes).toBe("Explain Q4 growth driver");
    expect(firstSlide.elements).toHaveLength(3);

    const shape = firstSlide.elements[0];
    expect(shape.kind).toBe("shape");
    if (shape.kind === "shape") {
      expect(shape.frame.leftPct).toBeCloseTo(5, 1);
      expect(shape.frame.topPct).toBeCloseTo(5, 1);
      expect(shape.frame.widthPct).toBeCloseTo(90, 1);
      expect(shape.fillColor).toBe("#2563EB");
      expect(shape.verticalAlign).toBe("middle");
      expect(shape.paragraphs[0].align).toBe("center");
      expect(shape.paragraphs[0].runs[0]).toMatchObject({
        kind: "text",
        text: "Slide Ordered First",
        style: { bold: true, fontSizePt: 32, color: "#FFFFFF" },
      });
    }

    const img = firstSlide.elements[1];
    expect(img.kind).toBe("image");
    if (img.kind === "image") {
      expect(img.alt).toBe("Revenue Chart");
      expect(img.frame.leftPct).toBeCloseTo(50, 1);
      expect(img.dataUri.startsWith("data:image/png;base64,")).toBe(true);
    }

    const tbl = firstSlide.elements[2];
    expect(tbl.kind).toBe("table");
    if (tbl.kind === "table") {
      expect(tbl.colWidthsPct).toEqual([50, 50]);
      expect(tbl.rows[0][0].paragraphs[0].runs[0]).toMatchObject({
        kind: "text",
        text: "Region",
      });
    }

    const secondSlide = parsed.slides[1];
    expect(secondSlide.elements[0].kind).toBe("shape");
  });

  it("inspects .pdf files safely and falls back gracefully on corrupted archives", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-ooxml-test-"));
    tempDirs.push(dir);

    const pdfPath = path.join(dir, "sample.pdf");
    await fs.writeFile(
      pdfPath,
      Buffer.from(
        "%PDF-1.4\n1 0 obj << /Title (Board Packet) /Author (Finance Team) >> endobj\n2 0 obj << /Type /Page >> endobj\n3 0 obj << /Type /Page >> endobj\n%%EOF\n",
      ),
    );
    const pdfView = await parseOfficeRealView(pdfPath);
    expect(pdfView.kind).toBe("pdf");
    if (pdfView.kind === "pdf") {
      expect(pdfView.title).toBe("Board Packet");
      expect(pdfView.author).toBe("Finance Team");
      expect(pdfView.pageCountHint).toBe(2);
      expect(pdfView.sizeBytes).toBeGreaterThan(20);
    }

    const badDocxPath = path.join(dir, "broken.docx");
    await fs.writeFile(badDocxPath, Buffer.from("not a zip"));
    const errView = await parseOfficeRealView(badDocxPath);
    expect(errView.kind).toBe("error");
    if (errView.kind === "error") {
      expect(errView.fileType).toBe("docx");
      expect(errView.error.length).toBeGreaterThan(0);
    }
  });

  it("creates and surgically edits real .docx documents while preserving existing media and styles", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-docx-edit-"));
    tempDirs.push(dir);
    const docxPath = path.join(dir, "spec.docx");

    const createRes = await editDocxDocument(docxPath, [
      { type: "append_paragraph", text: "System Spec", headingLevel: 1 },
      { type: "append_paragraph", text: "Draft status: pending review" },
      { type: "append_table", headers: ["Component", "Owner"], rows: [["Router", "Core"]] },
    ]);
    expect(createRes.ok).toBe(true);
    expect(createRes.paragraphCount).toBe(2);
    expect(createRes.tableCount).toBe(1);

    const editRes = await editDocxDocument(docxPath, [
      { type: "replace_text", search: "pending review", replace: "approved" },
      { type: "insert_paragraph", index: 1, text: "Executive Overview", headingLevel: 2 },
      { type: "append_paragraph", text: "Temporary note" },
      { type: "delete_paragraph", index: 3 },
      { type: "replace_paragraph", index: 0, text: "Final System Spec", headingLevel: 1, align: "center" },
    ]);
    expect(editRes.paragraphCount).toBe(3);
    expect(editRes.tableCount).toBe(1);

    const view = await parseOfficeRealView(docxPath);
    expect(view.kind).toBe("docx");
    if (view.kind === "docx") {
      const texts = view.blocks
        .filter((b) => b.kind === "paragraph")
        .map((b) => b.runs.map((r) => (r.kind === "text" ? r.text : "")).join(""));
      expect(texts).toEqual([
        "Final System Spec",
        "Executive Overview",
        "Draft status: approved",
      ]);
      expect(view.blocks.some((b) => b.kind === "table")).toBe(true);
    }

    const extracted = await extractOfficeText(docxPath);
    expect(extracted.type).toBe("docx");
    expect(extracted.text).toContain("Final System Spec");
    expect(extracted.text).toContain("Draft status: approved");
  });

  it("creates and surgically edits real .pptx decks in presentation order with notes and reorder/delete", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-pptx-edit-"));
    tempDirs.push(dir);
    const pptxPath = path.join(dir, "deck.pptx");

    const createRes = await editPptxDeck(pptxPath, [
      { type: "append_slide", title: "Q4 Architecture", bullets: ["Low latency", "Zero bloat"], notes: "Intro notes" },
      { type: "append_slide", title: "Metrics", body: ["p99 = 12ms"] },
      { type: "append_slide", title: "Appendix", body: ["Extra"] },
    ]);
    expect(createRes.ok).toBe(true);
    expect(createRes.slideCount).toBe(3);

    const editRes = await editPptxDeck(pptxPath, [
      { type: "update_slide_text", slideIndex: 2, title: "Key Metrics", bullets: ["p99 = 8ms", "99.99% SLA"] },
      { type: "replace_text", search: "Zero bloat", replace: "Real OOXML" },
      { type: "set_notes", slideIndex: 2, notes: "Highlight latency drop" },
      { type: "reorder_slide", fromIndex: 2, toIndex: 1 },
      { type: "delete_slide", slideIndex: 3 },
    ]);
    expect(editRes.slideCount).toBe(2);

    const view = await parseOfficeRealView(pptxPath);
    expect(view.kind).toBe("pptx");
    if (view.kind === "pptx") {
      expect(view.slides).toHaveLength(2);
      expect(view.slides[0].notes).toBe("Highlight latency drop");
      expect(view.slides[1].notes).toBe("Intro notes");
      const slide1Text = JSON.stringify(view.slides[0].elements);
      const slide2Text = JSON.stringify(view.slides[1].elements);
      expect(slide1Text).toContain("Key Metrics");
      expect(slide1Text).toContain("99.99% SLA");
      expect(slide2Text).toContain("Real OOXML");
    }

    const extracted = await extractOfficeText(pptxPath);
    expect(extracted.type).toBe("pptx");
    expect(extracted.text).toContain("Key Metrics");
  });

  it("supports rich .docx editing: styled runs, lists, headers/footers, page setup, update_table, page break, and insert_image", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-docx-rich-"));
    tempDirs.push(dir);
    const docxPath = path.join(dir, "rich.docx");
    const imgPath = path.join(dir, "badge.png");
    await fs.writeFile(imgPath, PNG_1X1);

    await editDocxDocument(docxPath, [
      {
        type: "append_paragraph",
        text: "",
        runs: [
          { text: "Quarterly ", bold: true, color: "#1D4ED8", fontSizePt: 16 },
          { text: "Portal", underline: true, href: "https://example.com/q4" },
        ],
      },
      { type: "append_paragraph", text: "First bullet", listType: "bullet" },
      { type: "insert_table", headers: ["Metric", "Value"], rows: [["Uptime", "99.9%"]], headerFill: "#1E293B", zebraFill: "#F8FAFC" },
      { type: "update_table", tableIndex: 0, setCells: [{ row: 1, col: 1, text: "99.99%", bold: true }], appendRows: [["Latency", "9ms"]] },
      { type: "insert_image", resolvedImageAbsPath: imgPath, widthPt: 60, heightPt: 60, alt: "Badge", align: "center" },
      { type: "insert_page_break" },
      { type: "append_paragraph", text: "Page Two", borderLeft: "3px solid #2563EB", backgroundColor: "#EFF6FF" },
      { type: "set_header_footer", headerText: "Confidential Brief", footerText: "Page Footer" },
      { type: "set_page_setup", preset: "a4", orientation: "landscape", marginLeftPt: 36 },
      { type: "update_paragraph_style", index: 1, bold: true, color: "#0F172A" },
    ]);

    const view = await parseOfficeRealView(docxPath);
    expect(view.kind).toBe("docx");
    if (view.kind === "docx") {
      expect(view.headerText).toBe("Confidential Brief");
      expect(view.footerText).toBe("Page Footer");
      expect(view.pageSetup.widthPt).toBeGreaterThan(view.pageSetup.heightPt);
      expect(view.pageSetup.marginLeftPt).toBe(36);
      expect(view.mediaCount).toBe(1);
      expect(view.blocks.some((b) => b.kind === "pageBreak")).toBe(true);

      const tbl = view.blocks.find((b) => b.kind === "table");
      expect(tbl?.kind).toBe("table");
      if (tbl?.kind === "table") {
        expect(tbl.rows).toHaveLength(3);
        const valText = tbl.rows[1].cells[1].blocks[0].runs[0];
        expect(valText).toMatchObject({ kind: "text", text: "99.99%", style: { bold: true } });
      }
    }
  });

  it("parses slideMaster inheritance, connectors, embedded charts, PDF per-page text, and .xlsx/.csv via parseOfficeRealView", async () => {
    const zip = new AdmZip();
    zip.addFile(
      "ppt/theme/theme1.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme name="T"><a:dk1><a:srgbClr val="111827"/></a:dk1><a:lt1><a:srgbClr val="F1F5F9"/></a:lt1><a:accent1><a:srgbClr val="2563EB"/></a:accent1></a:clrScheme></a:themeElements></a:theme>`,
      ),
    );
    zip.addFile(
      "ppt/presentation.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="r1"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
      ),
    );
    zip.addFile(
      "ppt/_rels/presentation.xml.rels",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`,
      ),
    );
    zip.addFile(
      "ppt/slideMasters/slideMaster1.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill></p:bgPr></p:bg><p:spTree/></p:cSld><p:txStyles><p:titleStyle><a:lvl1pPr algn="ctr"><a:defRPr sz="3600"><a:solidFill><a:srgbClr val="F8FAFC"/></a:solidFill></a:defRPr></a:lvl1pPr></p:titleStyle></p:txStyles></p:sldMaster>`,
      ),
    );
    zip.addFile(
      "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rM" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`,
      ),
    );
    zip.addFile(
      "ppt/slideLayouts/slideLayout1.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sldLayout>`,
      ),
    );
    zip.addFile(
      "ppt/charts/chart1.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:title><c:tx><c:rich><a:p><a:r><a:t>ARR by Quarter</a:t></a:r></a:p></c:rich></c:tx></c:title><c:plotArea><c:barChart><c:barDir val="col"/><c:ser><c:tx><c:strRef><c:strCache><c:pt idx="0"><c:v>2026</c:v></c:pt></c:strCache></c:strRef></c:tx><c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>Q1</c:v></c:pt><c:pt idx="1"><c:v>Q2</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>120</c:v></c:pt><c:pt idx="1"><c:v>180</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>`,
      ),
    );
    zip.addFile(
      "ppt/slides/_rels/slide1.xml.rels",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rL" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rC" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/></Relationships>`,
      ),
    );
    zip.addFile(
      "ppt/slides/slide1.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="609600" y="342900"/><a:ext cx="10972800" cy="685800"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:t>Inherited Master Title</a:t></a:r></a:p></p:txBody></p:sp><p:cxnSp><p:spPr><a:xfrm><a:off x="1000000" y="2000000"/><a:ext cx="3000000" cy="0"/></a:xfrm><a:prstGeom prst="straightConnector1"/><a:ln w="25400"><a:solidFill><a:srgbClr val="38BDF8"/></a:solidFill><a:tailEnd type="triangle"/></a:ln></p:spPr></p:cxnSp><p:graphicFrame><p:xfrm><a:off x="1000000" y="2500000"/><a:ext cx="6000000" cy="3000000"/></p:xfrm><a:graphic><a:graphicData><c:chart r:id="rC"/></a:graphicData></a:graphic></p:graphicFrame></p:spTree></p:cSld></p:sld>`,
      ),
    );

    const parsed = parsePptxBuffer(zip.toBuffer());
    expect(parsed.slides[0].backgroundColor).toBe("#0F172A");
    const titleShape = parsed.slides[0].elements[0];
    expect(titleShape.kind).toBe("shape");
    if (titleShape.kind === "shape") {
      expect(titleShape.paragraphs[0].runs[0]).toMatchObject({
        kind: "text",
        text: "Inherited Master Title",
        style: { color: "#F8FAFC", fontSizePt: 36 },
      });
    }
    const conn = parsed.slides[0].elements[1];
    expect(conn).toMatchObject({
      kind: "shape",
      geometry: "line",
      borderColor: "#38BDF8",
      lineEndArrow: "triangle",
    });
    const chart = parsed.slides[0].elements[2];
    expect(chart).toMatchObject({
      kind: "chart",
      chartType: "col",
      title: "ARR by Quarter",
      categories: ["Q1", "Q2"],
      series: [{ name: "2026", values: [120, 180] }],
    });

    // Also verify expanded pptx editing + spreadsheet routing via parseOfficeRealView
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-office-all-"));
    tempDirs.push(dir);
    const deckPath = path.join(dir, "expanded.pptx");
    const imgPath = path.join(dir, "icon.png");
    await fs.writeFile(imgPath, PNG_1X1);

    await editPptxDeck(deckPath, [
      { type: "append_slide", title: "Slide 1", bullets: ["One"], backgroundColor: "#FFFFFF" },
      { type: "duplicate_slide", slideIndex: 1 },
      { type: "set_slide_background", slideIndex: 2, backgroundColor: "#F1F5F9" },
      { type: "add_shape", slideIndex: 2, geometry: "rightArrow", leftPct: 10, topPct: 50, widthPct: 20, heightPct: 12, text: "Next", fillColor: "#2563EB", textColor: "#FFFFFF" },
      { type: "update_element", slideIndex: 2, elementIndex: 2, text: "Go Forward" },
      { type: "add_table", slideIndex: 2, headers: ["K", "V"], rows: [["A", "1"]] },
      { type: "add_image", slideIndex: 2, resolvedImageAbsPath: imgPath, leftPct: 70, topPct: 50, widthPct: 15, heightPct: 15, alt: "Icon" },
      { type: "delete_element", slideIndex: 2, elementIndex: 1 },
    ]);
    const deckView = await parseOfficeRealView(deckPath);
    expect(deckView.kind).toBe("pptx");
    if (deckView.kind === "pptx") {
      expect(deckView.slides).toHaveLength(2);
      expect(deckView.slides[1].backgroundColor).toBe("#F1F5F9");
      expect(JSON.stringify(deckView.slides[1].elements)).toContain("Go Forward");
      expect(deckView.slides[1].elements.some((e) => e.kind === "table")).toBe(true);
      expect(deckView.slides[1].elements.some((e) => e.kind === "image")).toBe(true);
    }

    const xlsxPath = path.join(dir, "routed.xlsx");
    await editXlsxWorkbook(xlsxPath, [{ type: "set_cells", cells: { A1: "Hello", B1: 99 } }]);
    const xlsxView = await parseOfficeRealView(xlsxPath);
    expect(xlsxView.kind).toBe("xlsx");
    const xlsxText = await extractOfficeText(xlsxPath);
    expect(xlsxText.type).toBe("xlsx");
    expect(xlsxText.text).toContain("Hello");

    const pdfPath = path.join(dir, "pages.pdf");
    await fs.writeFile(
      pdfPath,
      "%PDF-1.4\n1 0 obj << /Type /Page /Contents 2 0 R >> endobj\n2 0 obj << >>\nstream\nBT (Page One Text) Tj ET\nendstream\nendobj\n3 0 obj << /Type /Page /Contents 4 0 R >> endobj\n4 0 obj << >>\nstream\nBT (Page Two Text) Tj ET\nendstream\nendobj\n%%EOF\n",
    );
    const pdfView = await parseOfficeRealView(pdfPath);
    expect(pdfView.kind).toBe("pdf");
    if (pdfView.kind === "pdf") {
      expect(pdfView.pages).toEqual([
        { pageNumber: 1, text: "Page One Text" },
        { pageNumber: 2, text: "Page Two Text" },
      ]);
      expect(pdfView.extractedText).toContain("Page Two Text");
    }
  });

  it("enforces zip entry, zlib output, and media size caps in PDF/DOCX/PPTX", async () => {
    const { deflateSync } = await import("node:zlib");
    const { MAX_MEDIA_ENTRY_BYTES, MAX_XML_ENTRY_BYTES } = await import("./xml-utils");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-office-caps-"));
    tempDirs.push(dir);

    // 1. Oversized compressed PDF content stream (> 10MB inflated) should fail safely via maxOutputLength
    const hugeContent = Buffer.from(`BT (${"A".repeat(MAX_XML_ENTRY_BYTES + 1024)}) Tj ET`, "latin1");
    const deflatedHuge = deflateSync(hugeContent);
    const bombPdfPath = path.join(dir, "bomb.pdf");
    const pdfPrefix = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Page /Contents 2 0 R >> endobj\n2 0 obj << >>\nstream\n", "latin1");
    const pdfSuffix = Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1");
    await fs.writeFile(bombPdfPath, Buffer.concat([pdfPrefix, deflatedHuge, pdfSuffix]));

    const bombPdfView = await parseOfficeRealView(bombPdfPath);
    expect(bombPdfView.kind).toBe("pdf");
    if (bombPdfView.kind === "pdf") {
      expect(bombPdfView.extractedText).toBeUndefined();
    }

    // 2. editDocxDocument rejects word/document.xml whose header.size > MAX_XML_ENTRY_BYTES before getData()
    const docxPath = path.join(dir, "cap.docx");
    await editDocxDocument(docxPath, [{ type: "append_paragraph", text: "Hello" }]);
    const bombDocxPath = path.join(dir, "bomb.docx");
    const bombZip = new AdmZip();
    bombZip.addFile(
      "word/document.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${"A".repeat(MAX_XML_ENTRY_BYTES + 128)}</w:t></w:r></w:p></w:body></w:document>`,
      ),
    );
    await fs.writeFile(bombDocxPath, bombZip.toBuffer());
    await expect(
      editDocxDocument(bombDocxPath, [{ type: "append_paragraph", text: "World" }]),
    ).rejects.toThrow(/maximum supported size/i);

    // 3. PPTX add_image and DOCX insert_image reject images > MAX_MEDIA_ENTRY_BYTES before fs.readFile()
    const deckPath = path.join(dir, "cap.pptx");
    await editPptxDeck(deckPath, [{ type: "append_slide", title: "S1" }]);
    const bigImgPath = path.join(dir, "big.png");
    await fs.writeFile(bigImgPath, PNG_1X1);
    const statSpy = vi.spyOn(fs, "stat").mockResolvedValue({
      size: MAX_MEDIA_ENTRY_BYTES + 1,
    } as Awaited<ReturnType<typeof fs.stat>>);
    const readSpy = vi.spyOn(fs, "readFile");
    try {
      await expect(
        editPptxDeck(deckPath, [
          {
            type: "add_image",
            slideIndex: 1,
            resolvedImageAbsPath: bigImgPath,
            leftPct: 10,
            topPct: 10,
            widthPct: 20,
            heightPct: 20,
          },
        ]),
      ).rejects.toThrow(/8MB limit/);
      expect(readSpy).not.toHaveBeenCalledWith(bigImgPath);

      await expect(
        editDocxDocument(docxPath, [
          {
            type: "insert_image",
            resolvedImageAbsPath: bigImgPath,
          },
        ]),
      ).rejects.toThrow(/8MB limit/);
      expect(readSpy).not.toHaveBeenCalledWith(bigImgPath);
    } finally {
      statSpy.mockRestore();
      readSpy.mockRestore();
    }
  });

  it("clones templates cleanly stripping orphaned rels, and supports DOCX row cloning, cell merges, per-cell styles, cell images, anchors, and split-run header/footer replace_text", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-docx-adv-"));
    tempDirs.push(dir);
    const templatePath = path.join(dir, "template.docx");
    const clonedPath = path.join(dir, "out", "report.docx");
    const imgPath = path.join(dir, "curve.png");
    await fs.writeFile(imgPath, PNG_1X1);

    // Build a template with an orphaned chart rel & part plus split runs in header & table
    const tplZip = new AdmZip();
    tplZip.addFile(
      "[Content_Types].xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
        <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
          <Default Extension="rels" ContentType="application/vnd.openxmlformats-officedocument.relationships+xml"/>
          <Default Extension="xml" ContentType="application/xml"/>
          <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
          <Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>
          <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
        </Types>`,
      ),
    );
    tplZip.addFile(
      "_rels/.rels",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
        </Relationships>`,
      ),
    );
    tplZip.addFile(
      "word/_rels/document.xml.rels",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rHdr1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>
          <Relationship Id="rFtr1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
          <Relationship Id="rOrphanChart" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="charts/chart1.xml"/>
        </Relationships>`,
      ),
    );
    tplZip.addFile("word/charts/chart1.xml", Buffer.from(`<c:chartSpace/>`));
    tplZip.addFile(
      "word/header1.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Site: </w:t></w:r><w:r><w:t>{{SITE</w:t></w:r><w:r><w:t>_NAME}}</w:t></w:r></w:p></w:hdr>`,
      ),
    );
    tplZip.addFile(
      "word/footer1.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Doc {{SITE_NAME}}</w:t></w:r></w:p></w:ftr>`,
      ),
    );
    tplZip.addFile(
      "word/document.xml",
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <w:body>
            <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Report: </w:t></w:r><w:r><w:t>{{SITE</w:t></w:r><w:r><w:t>_NAME}}</w:t></w:r></w:p>
            <w:tbl>
              <w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid>
              <w:tr>
                <w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Key</w:t></w:r></w:p></w:tc>
                <w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Val</w:t></w:r></w:p></w:tc>
                <w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Plot</w:t></w:r></w:p></w:tc>
              </w:tr>
              <w:tr>
                <w:tc><w:p><w:r><w:rPr><w:i/></w:rPr><w:t>TemplateRow</w:t></w:r></w:p></w:tc>
                <w:tc><w:p><w:r><w:t>0</w:t></w:r></w:p></w:tc>
                <w:tc><w:p><w:r><w:t>img</w:t></w:r></w:p></w:tc>
              </w:tr>
            </w:tbl>
            <w:sectPr><w:headerReference w:type="default" r:id="rHdr1"/><w:footerReference w:type="default" r:id="rFtr1"/></w:sectPr>
          </w:body>
        </w:document>`,
      ),
    );
    await fs.writeFile(templatePath, tplZip.toBuffer());

    const cloneRes = await cloneOfficeTemplate(templatePath, clonedPath);
    expect(cloneRes.ok).toBe(true);
    expect(cloneRes.removedOrphanRels).toBe(1);
    expect(cloneRes.removedOrphanParts).toBe(1);

    const clonedZipCheck = new AdmZip(await fs.readFile(clonedPath));
    expect(clonedZipCheck.getEntry("word/charts/chart1.xml")).toBeNull();
    expect(clonedZipCheck.readAsText("word/_rels/document.xml.rels")).not.toContain("rOrphanChart");

    // Now edit cloned docx using all new surgical operations
    await editDocxDocument(clonedPath, [
      { type: "replace_text", search: "{{SITE_NAME}}", replace: "Substation Alpha" },
      {
        type: "clone_table_row",
        tableIndex: 0,
        sourceRowIndex: 1,
        rows: [
          ["Row A", "10", ""],
          ["Row B", "20", ""],
        ],
      },
      {
        type: "update_table",
        tableIndex: 0,
        setCells: [
          {
            row: 1,
            col: 1,
            text: "Styled",
            bold: true,
            italic: true,
            fontFamily: "Times New Roman",
            fontSizePt: 11,
            color: "#1E293B",
            fill: "#E0F2FE",
            align: "center",
            vAlign: "middle",
            borders: { all: "1px solid #0284C7" },
          },
        ],
      },
      { type: "merge_table_cells", tableIndex: 0, startRow: 1, startCol: 2, endRow: 3, endCol: 2 },
      { type: "insert_image", tableIndex: 0, rowIndex: 1, colIndex: 2, resolvedImageAbsPath: imgPath, widthPt: 40, heightPt: 40, align: "center" },
      { type: "insert_paragraph", anchor: { tableIndex: 0, position: "after" }, text: "After Table Section", bold: true },
      { type: "copy_block", source: { paragraphIndex: 0 }, target: { matchText: "After Table Section", position: "after" } },
    ]);

    const view = await parseOfficeRealView(clonedPath);
    expect(view.kind).toBe("docx");
    if (view.kind === "docx") {
      expect(view.headerText).toBe("Site: Substation Alpha");
      expect(view.footerText).toBe("Doc Substation Alpha");
      const firstP = view.blocks[0];
      expect(firstP.kind).toBe("paragraph");
      if (firstP.kind === "paragraph") {
        // Bold label run preserved, non-bold replacement run preserved!
        expect(firstP.runs[0]).toMatchObject({ kind: "text", text: "Report: ", style: { bold: true } });
        expect(firstP.runs[1]).toMatchObject({ kind: "text", text: "Substation Alpha" });
        if (firstP.runs[1].kind === "text") {
          expect(firstP.runs[1].style?.bold).toBeUndefined();
        }
      }
      const summary = summarizeOfficeRealView(view, "out/report.docx");
      expect(summary.kind).toBe("docx");
      if (summary.kind === "docx") {
        expect(summary.tableCount).toBe(1);
        const tblSummary = summary.blocks.find((b) => b.type === "table");
        expect(tblSummary?.type).toBe("table");
        if (tblSummary?.type === "table") {
          expect(tblSummary.tableIndex).toBe(0);
          expect(tblSummary.rowCount).toBe(4);
          expect(tblSummary.spans?.some((s) => s.row === 1 && s.col === 2 && s.rowSpan === 3 && s.vMerge === "restart")).toBe(true);
          expect(tblSummary.spans?.some((s) => s.row === 2 && s.col === 2 && s.vMerge === "continue")).toBe(true);
          expect(tblSummary.cellDetails[1][1].style).toMatchObject({
            bold: true,
            italic: true,
            fontFamily: "Times New Roman",
            fontSizePt: 11,
            fill: "#E0F2FE",
            align: "center",
            vAlign: "middle",
          });
          expect(tblSummary.cellDetails[1][2].hasImage).toBe(true);
        }
      }
    }

    // LibreOffice detection helper returns gracefully when binary is absent
    const prevLo = process.env.LIBREOFFICE_PATH;
    process.env.LIBREOFFICE_PATH = path.join(dir, "nonexistent-soffice");
    try {
      const bin = await detectLibreOfficeBinary();
      // Either null or a real local install if installed in standard Program Files; convert must never throw
      expect(bin === null || typeof bin === "string").toBe(true);
      const convRes = await convertOfficeWithLibreOffice(clonedPath, { format: "pdf", outputDir: dir });
      expect(typeof convRes.available).toBe("boolean");
      expect(Array.isArray(convRes.outputFiles)).toBe(true);
    } finally {
      if (prevLo === undefined) delete process.env.LIBREOFFICE_PATH;
      else process.env.LIBREOFFICE_PATH = prevLo;
    }
  });

  it("caches parsed OfficeRealView by mtime/size, invalidates on edit, and parses multi-slide PPTX fast", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-office-cache-"));
    tempDirs.push(dir);
    const docxPath = path.join(dir, "cached.docx");
    await editDocxDocument(docxPath, [
      { type: "insert_paragraph", text: "Version One" },
    ]);

    const first = await parseOfficeRealView(docxPath);
    const second = await parseOfficeRealView(docxPath);
    // Exact object reference returned from mtime/size-keyed LRU cache
    expect(second).toBe(first);

    const extracted = await extractOfficeText(docxPath);
    expect(extracted.text).toContain("Version One");

    // Mutating the document invalidates the cache immediately
    await editDocxDocument(docxPath, [
      { type: "replace_text", search: "Version One", replace: "Version Two" },
    ]);
    const third = await parseOfficeRealView(docxPath);
    expect(third).not.toBe(first);
    const extractedAfter = await extractOfficeText(docxPath);
    expect(extractedAfter.text).toContain("Version Two");

    // Multi-slide PPTX parsing reuses shared layout/master/theme parts across slides
    const pptxPath = path.join(dir, "deck.pptx");
    const slideOps = Array.from({ length: 20 }, (_, i) => ({
      type: "append_slide" as const,
      title: `Slide ${i + 1}`,
      bullets: [`Point A for ${i + 1}`, `Point B for ${i + 1}`],
    }));
    await editPptxDeck(pptxPath, slideOps);
    const t0 = performance.now();
    const deck = await parseOfficeRealView(pptxPath);
    const coldMs = performance.now() - t0;
    const t1 = performance.now();
    const deckCached = await parseOfficeRealView(pptxPath);
    const warmMs = performance.now() - t1;

    expect(deck.kind).toBe("pptx");
    expect(deckCached).toBe(deck);
    expect(coldMs).toBeLessThan(3000);
    expect(warmMs).toBeLessThan(50);
  });

  it("parses PDF /Pages /Kids order, TJ kerning, UTF-16BE title, DOCX docDefaults/gridBefore/tracked-changes, and PPTX theme fonts/diagnostics", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-ooxml-"));
    tempDirs.push(dir);
    const { default: JSZip } = await import("jszip");
    // 1. PDF with out-of-object-order /Pages -> /Kids, TJ kerning, and UTF-16BE /Title
    const pdfRaw = [
      "%PDF-1.4",
      "5 0 obj << /Type /Catalog /Pages 4 0 R >> endobj",
      "4 0 obj << /Type /Pages /Kids [3 0 R 2 0 R] /Count 2 >> endobj",
      "2 0 obj << /Type /Page /Parent 4 0 R /Contents 6 0 R >> endobj",
      "3 0 obj << /Type /Page /Parent 4 0 R /Contents 7 0 R >> endobj",
      "6 0 obj << /Length 44 >> stream\nBT /F1 12 Tf [(Second) -250 (Page)] TJ ET\nendstream endobj",
      "7 0 obj << /Length 43 >> stream\nBT /F1 12 Tf [(First) -250 (Page)] TJ ET\nendstream endobj",
      "8 0 obj << /Title <FEFF005200650070006F00720074> >> endobj",
      "%%EOF",
    ].join("\n");
    const pdfPath = path.join(dir, "ordered.pdf");
    await fs.writeFile(pdfPath, pdfRaw, "latin1");
    const pdfView = await parseOfficeRealView(pdfPath);
    expect(pdfView.kind).toBe("pdf");
    if (pdfView.kind === "pdf") {
      expect(pdfView.title).toBe("Report");
      expect(pdfView.pages!.map((p) => p.text)).toEqual(["First Page", "Second Page"]);
    }

    // 2. DOCX with docDefaults, rStyle, w:ins tracked change, and w:gridBefore
    const docxZip = new JSZip();
    docxZip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>`);
    docxZip.file(
      "word/styles.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Georgia"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>
        <w:style w:type="character" w:styleId="AccentChar"><w:rPr><w:b/><w:color w:val="1D4ED8"/></w:rPr></w:style>
      </w:styles>`,
    );
    docxZip.file(
      "word/document.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p>
            <w:r><w:t>Base</w:t></w:r>
            <w:ins w:id="1"><w:r><w:rPr><w:rStyle w:val="AccentChar"/></w:rPr><w:t> Added</w:t></w:r></w:ins>
          </w:p>
          <w:tbl>
            <w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>
            <w:tr>
              <w:trPr><w:gridBefore w:val="1"/></w:trPr>
              <w:tc><w:p><w:r><w:t>OffsetCell</w:t></w:r></w:p></w:tc>
            </w:tr>
          </w:tbl>
        </w:body>
      </w:document>`,
    );
    const docxPath = path.join(dir, "styled.docx");
    await fs.writeFile(docxPath, await docxZip.generateAsync({ type: "nodebuffer" }));
    const docxView = await parseOfficeRealView(docxPath);
    expect(docxView.kind).toBe("docx");
    if (docxView.kind === "docx") {
      const p = docxView.blocks[0];
      expect(p.kind).toBe("paragraph");
      if (p.kind === "paragraph") {
        expect(p.runs[0].kind === "text" ? p.runs[0].style?.fontFamily : undefined).toBe("Georgia");
        expect(p.runs[1].kind === "text" ? p.runs[1].text : undefined).toBe(" Added");
        expect(p.runs[1].kind === "text" ? p.runs[1].style?.bold : undefined).toBe(true);
      }
      const tbl = docxView.blocks[1];
      expect(tbl.kind).toBe("table");
      if (tbl.kind === "table") {
        expect(tbl.rows[0].cells).toHaveLength(1);
        expect(tbl.rows[0].cells[0].colIndex).toBe(1);
      }
    }

    // 3. PPTX diagnostics: lowContrast & textOverflow
    const pptxPath = path.join(dir, "diag.pptx");
    await editPptxDeck(pptxPath, [
      { type: "append_slide" },
      {
        type: "add_shape",
        slideIndex: 1,
        leftPct: 10,
        topPct: 10,
        widthPct: 20,
        heightPct: 4,
        fillColor: "#FFFFFF",
        textColor: "#F3F4F6",
        fontSizePt: 18,
        text: "Overflow text repeated many times to exceed the tiny box capacity! ".repeat(3),
      },
    ]);
    const pptxView = await parseOfficeRealView(pptxPath);
    expect(pptxView.kind).toBe("pptx");
    if (pptxView.kind === "pptx") {
      const summary = summarizeOfficeRealView(pptxView, "diag.pptx") as {
        slides: Array<{ diagnostics?: { lowContrast?: unknown[]; textOverflow?: unknown[] } }>;
      };
      expect(summary.slides[0].diagnostics?.lowContrast?.length).toBeGreaterThan(0);
      expect(summary.slides[0].diagnostics?.textOverflow?.length).toBeGreaterThan(0);
    }
  });

  it("writes rich PPTX typography, spacing, border dash, opacity, rotation, shadow, and vertical alignment", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-pptx-rich-"));
    tempDirs.push(dir);
    const pptxPath = path.join(dir, "rich.pptx");

    await editPptxDeck(pptxPath, [
      {
        type: "append_slide",
        title: "Styled Deck",
        body: ["Intro line"],
        titleFontSizePt: 34,
        bodyFontSizePt: 16,
        fontFamily: "Segoe UI",
        lineSpacing: 1.3,
        align: "left",
      },
      {
        type: "add_shape",
        slideIndex: 1,
        geometry: "roundRect",
        leftPct: 10,
        topPct: 40,
        widthPct: 50,
        heightPct: 30,
        paragraphs: ["Key Metric", "42% YoY"],
        bullet: true,
        bulletChar: "▸",
        fillColor: "#112233",
        opacity: 0.85,
        borderColor: "#33E3F0",
        borderWidthPt: 2,
        borderDash: "dash",
        rotationDeg: 15,
        cornerRadius: 0.2,
        shadow: true,
        textColor: "#FFFFFF",
        fontSizePt: 14,
        bold: true,
        italic: true,
        underline: true,
        strike: true,
        letterSpacingPt: 1.5,
        lineSpacing: 1.25,
        spaceBeforePt: 4,
        spaceAfterPt: 6,
        fontFamily: "Calibri",
        align: "justify",
        verticalAlign: "bottom",
      },
    ]);

    const zip = new AdmZip(await fs.readFile(pptxPath));
    const slideXml = zip.getEntry("ppt/slides/slide1.xml")?.getData().toString("utf8") ?? "";
    expect(slideXml).toContain('i="1"');
    expect(slideXml).toContain('u="sng"');
    expect(slideXml).toContain('strike="sngStrike"');
    expect(slideXml).toContain('spc="150"');
    expect(slideXml).toContain('algn="just"');
    expect(slideXml).toContain('anchor="b"');
    expect(slideXml).toContain('rot="900000"');
    expect(slideXml).toContain('<a:alpha val="85000"/>');
    expect(slideXml).toContain('<a:prstDash val="dash"/>');
    expect(slideXml).toContain("<a:outerShdw");
    expect(slideXml).toContain('<a:buChar char="▸"/>');
    expect(slideXml).toContain('<a:lnSpc><a:spcPct val="125000"/></a:lnSpc>');
    expect(slideXml).toContain('typeface="Segoe UI"');
    expect(slideXml).toContain('typeface="Calibri"');
  });
});
