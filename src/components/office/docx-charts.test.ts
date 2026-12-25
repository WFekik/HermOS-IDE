import { describe, it, expect } from "vitest";
import { applySavedExtentToDrawingXml, extractChartInfoFromSrc } from "./docx-charts";

describe("docx-charts resize helpers", () => {
  it("extracts chart docPrId and viewBox dimensions from marker SVG data URI", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 280"><!--hermos-chart:19--></svg>`;
    const src = `data:image/svg+xml;base64,${btoa(svg)}`;
    expect(extractChartInfoFromSrc(src)).toEqual({
      docPrId: "19",
      width: 420,
      height: 280,
    });
    expect(extractChartInfoFromSrc("data:image/png;base64,AAAA")).toBeNull();
  });

  it("preserves resized extents from Eigenpal's saved drawing XML when restoring native chart XML", () => {
    const original = `<w:drawing><wp:inline><wp:extent cx="3429000" cy="2286000"/><wp:docPr id="19" name="Chart 1"/><a:graphic><a:graphicData><c:chart r:id="rId5"/></a:graphicData></a:graphic><a:xfrm><a:off x="0" y="0"/><a:ext cx="3429000" cy="2286000"/></a:xfrm></wp:inline></w:drawing>`;
    const saved = `<w:drawing><wp:inline><wp:extent cx="5143500" cy="3048000"/><wp:docPr id="19" name="Chart 1"/></wp:inline></w:drawing>`;

    const restored = applySavedExtentToDrawingXml(original, saved);
    expect(restored).toContain('<wp:extent cx="5143500" cy="3048000"/>');
    expect(restored).toContain('<a:ext cx="5143500" cy="3048000"/>');
    expect(restored).toContain('<c:chart r:id="rId5"/>');
  });
});
