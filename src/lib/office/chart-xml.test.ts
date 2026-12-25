import { describe, it, expect } from "vitest";
import { parseChartColorStyleXmlText, parseDrawingChartXmlText } from "./chart-xml";
import { renderOfficeChartSvg, renderOfficeChartSvgInner, formatOoxmlNumber } from "@/components/office/office-chart-svg";

describe("DrawingML chart color and marker fidelity", () => {
  const themeColors = {
    dk1: "000000",
    lt1: "FFFFFF",
    accent1: "4472C4",
    accent2: "ED7D31",
    accent3: "A5A5A5",
  };

  it("parses Office 2013+ chart color style parts", () => {
    const colorsXml = `
      <cs:colorStyle xmlns:cs="http://schemas.microsoft.com/office/drawing/2012/chartStyle" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <a:srgbClr val="112233"/>
        <a:schemeClr val="accent2"/>
      </cs:colorStyle>
    `;
    expect(parseChartColorStyleXmlText(colorsXml, themeColors)).toEqual(["#112233", "#ED7D31"]);
  });

  it("uses chartColorPalette and theme accent colors instead of hardcoded fallbacks", () => {
    const chartXml = `
      <c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <c:chart>
          <c:legend><c:legendPos val="b"/></c:legend>
          <c:plotArea>
            <c:scatterChart>
              <c:scatterStyle val="smooth"/>
              <c:ser>
                <c:tx><c:v>Curve</c:v></c:tx>
                <c:xVal><c:numLit><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt></c:numLit></c:xVal>
                <c:yVal><c:numLit><c:pt idx="0"><c:v>10</c:v></c:pt><c:pt idx="1"><c:v>20</c:v></c:pt></c:numLit></c:yVal>
              </c:ser>
              <c:ser>
                <c:tx><c:v>Kneepoint</c:v></c:tx>
                <c:spPr><a:ln><a:noFill/></a:ln></c:spPr>
                <c:marker>
                  <c:symbol val="star"/>
                  <c:size val="8"/>
                  <c:spPr><a:solidFill><a:srgbClr val="C00000"/></a:solidFill></c:spPr>
                </c:marker>
                <c:xVal><c:numLit><c:pt idx="0"><c:v>1.5</c:v></c:pt></c:numLit></c:xVal>
                <c:yVal><c:numLit><c:pt idx="0"><c:v>15</c:v></c:pt></c:numLit></c:yVal>
              </c:ser>
            </c:scatterChart>
            <c:valAx><c:axPos val="b"/></c:valAx>
            <c:valAx><c:axPos val="l"/></c:valAx>
          </c:plotArea>
        </c:chart>
      </c:chartSpace>
    `;

    const parsed = parseDrawingChartXmlText(chartXml, themeColors);
    expect(parsed).not.toBeNull();
    expect(parsed?.showLegend).toBe(true);
    expect(parsed?.legendPos).toBe("b");
    expect(parsed?.palette).toEqual(["#4472C4", "#ED7D31", "#A5A5A5"]);
    expect(parsed?.series[0].color).toBe("#4472C4");
    expect(parsed?.series[1].color).toBe("#C00000");

    const svg = renderOfficeChartSvgInner(parsed!, { width: 320, height: 180 });
    expect(svg).toContain('stroke="#4472C4"');
    expect(svg).toContain('fill="#C00000"');
    expect(svg).not.toContain("#2563EB");
    expect(svg).not.toContain("#10B981");
    // Line-only scatter style must not synthesize circle markers for the first series.
    expect(svg).not.toContain("<circle ");
    expect(svg).toContain("<polygon ");
  });

  it("supports per-point overrides on pie slices", () => {
    const svg = renderOfficeChartSvgInner(
      {
        chartType: "pie",
        categories: ["A", "B"],
        series: [{ name: "S", values: [60, 40], pointColors: ["#AA0000", "#00AA00"] }],
      },
      { width: 200, height: 200 },
    );
    expect(svg).toContain('fill="#AA0000"');
    expect(svg).toContain('fill="#00AA00"');
  });

  it("formats OOXML number codes cleanly for engineering log axes", () => {
    expect(formatOoxmlNumber(100, '0.0"V"')).toBe("100.0V");
    expect(formatOoxmlNumber(1, '0.0"V"')).toBe("1.0V");
    expect(formatOoxmlNumber(0.00001, '0.00000"A"')).toBe("0.00001A");
    expect(formatOoxmlNumber(0.001, '0.000"A"')).toBe("0.001A");
    expect(formatOoxmlNumber(1234.5, "#,##0.00")).toBe("1,234.50");
    expect(formatOoxmlNumber(0.25, "0%")).toBe("25%");
    expect(formatOoxmlNumber(1000, "0.0E+00")).toBe("1.0E+03");
    expect(formatOoxmlNumber(42, "General")).toBeNull();
  });

  it("parses chart/plot borders, gridline styles, and numCache formatCode for log-log scatter charts", () => {
    const chartXml = `
      <c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <c:spPr>
          <a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>
          <a:ln w="9525"><a:solidFill><a:srgbClr val="868686"/></a:solidFill></a:ln>
        </c:spPr>
        <c:chart>
          <c:plotArea>
            <c:spPr>
              <a:ln w="12700"><a:solidFill><a:srgbClr val="404040"/></a:solidFill></a:ln>
            </c:spPr>
            <c:scatterChart>
              <c:scatterStyle val="lineMarker"/>
              <c:ser>
                <c:tx><c:v>CT Curve</c:v></c:tx>
                <c:xVal>
                  <c:numRef>
                    <c:numCache>
                      <c:formatCode>0.00000"A"</c:formatCode>
                      <c:pt idx="0"><c:v>0.00009</c:v></c:pt>
                      <c:pt idx="1"><c:v>0.579</c:v></c:pt>
                    </c:numCache>
                  </c:numRef>
                </c:xVal>
                <c:yVal>
                  <c:numRef>
                    <c:numCache>
                      <c:formatCode>0.0"V"</c:formatCode>
                      <c:pt idx="0"><c:v>2.95</c:v></c:pt>
                      <c:pt idx="1"><c:v>92.44</c:v></c:pt>
                    </c:numCache>
                  </c:numRef>
                </c:yVal>
              </c:ser>
            </c:scatterChart>
            <c:valAx>
              <c:scaling><c:logBase val="10"/><c:min val="0.00001"/><c:max val="1"/></c:scaling>
              <c:axPos val="b"/>
              <c:majorGridlines><c:spPr><a:ln w="9525"><a:solidFill><a:srgbClr val="777777"/></a:solidFill></a:ln></c:spPr></c:majorGridlines>
              <c:minorGridlines><c:spPr><a:ln w="6350"><a:solidFill><a:srgbClr val="BDBDBD"/></a:solidFill></a:ln></c:spPr></c:minorGridlines>
              <c:numFmt formatCode="General" sourceLinked="1"/>
              <c:majorTickMark val="out"/>
              <c:title><c:tx><c:rich><a:p><a:r><a:t>I / A</a:t></a:r></a:p></c:rich></c:tx></c:title>
            </c:valAx>
            <c:valAx>
              <c:scaling><c:logBase val="10"/><c:min val="1"/><c:max val="100"/></c:scaling>
              <c:axPos val="l"/>
              <c:majorGridlines><c:spPr><a:ln><a:noFill/></a:ln></c:spPr></c:majorGridlines>
              <c:minorGridlines/>
              <c:numFmt formatCode='0.0"V"' sourceLinked="0"/>
              <c:title><c:tx><c:rich><a:p><a:r><a:t>U / V</a:t></a:r></a:p></c:rich></c:tx></c:title>
            </c:valAx>
          </c:plotArea>
        </c:chart>
      </c:chartSpace>
    `;

    const parsed = parseDrawingChartXmlText(chartXml, themeColors);
    expect(parsed?.chartBorder).toEqual({ color: "#868686", widthPx: 1 });
    expect(parsed?.plotBorder?.color).toBe("#404040");
    expect(parsed?.xAxis?.majorGridlines).toBe(true);
    expect(parsed?.xAxis?.majorGridlineStyle?.color).toBe("#777777");
    expect(parsed?.xAxis?.minorGridlineStyle?.color).toBe("#BDBDBD");
    expect(parsed?.xAxis?.numFmt).toBe('0.00000"A"');
    // <a:ln><a:noFill/></a:ln> disables major gridlines.
    expect(parsed?.yAxis?.majorGridlines).toBe(false);
    expect(parsed?.yAxis?.minorGridlines).toBe(true);
    expect(parsed?.yAxis?.numFmt).toBe('0.0"V"');

    const fullSvg = renderOfficeChartSvg(parsed!, {
      width: 420,
      height: 500,
      background: "#FFFFFF",
      showChartBorder: true,
      fontFamily: "Calibri, sans-serif",
    });
    expect(fullSvg).toContain('font-family="Calibri, sans-serif"');
    expect(fullSvg).toContain('stroke="#868686"');
    expect(fullSvg).toContain('stroke="#404040"');
    expect(fullSvg).toContain('stroke="#777777"');
    expect(fullSvg).toContain('stroke="#BDBDBD"');
    expect(fullSvg).toContain(">100.0V</text>");
    expect(fullSvg).toContain(">10.0V</text>");
    expect(fullSvg).toContain(">1.0V</text>");
    expect(fullSvg).toContain(">0.00001A</text>");
    expect(fullSvg).toContain(">I / A</text>");
    expect(fullSvg).toContain(">U / V</text>");
    expect(fullSvg).not.toContain("1e-5");
    expect(fullSvg).not.toContain("1e2");
  });

  it("renders readable decimals instead of scientific notation on log axes without numFmt", () => {
    const svg = renderOfficeChartSvgInner(
      {
        chartType: "scatter",
        categories: [],
        scatterStyle: "line",
        series: [{ name: "S", xValues: [0.0001, 0.1], values: [10, 1000] }],
        xAxis: { logBase: 10, min: 0.0001, max: 0.1, majorGridlines: true, minorGridlines: true },
        yAxis: { logBase: 10, min: 10, max: 10000, majorGridlines: true, minorGridlines: true },
      },
      { width: 380, height: 320 },
    );
    expect(svg).toContain(">0.0001</text>");
    expect(svg).toContain(">0.001</text>");
    expect(svg).toContain(">0.01</text>");
    expect(svg).toContain(">1000</text>");
    expect(svg).not.toContain(">1e-4</text>");
    expect(svg).not.toContain(">1e3</text>");
  });
});
