export type OfficeChartType =
  | "bar"
  | "col"
  | "line"
  | "pie"
  | "doughnut"
  | "area"
  | "scatter"
  | "other";

export interface OfficeChartLineStyle {
  color?: string;
  widthPx?: number;
  noLine?: boolean;
  dash?: string;
}

export interface OfficeChartMarker {
  symbol?: string;
  size?: number;
  color?: string;
  strokeColor?: string;
  noFill?: boolean;
}

export interface OfficeChartAxis {
  title?: string;
  titleFontSizePx?: number;
  titleColor?: string;
  titleBold?: boolean;
  logBase?: number;
  min?: number;
  max?: number;
  majorUnit?: number;
  minorUnit?: number;
  numFmt?: string;
  numFmtSourceLinked?: boolean;
  majorTickMark?: string;
  minorTickMark?: string;
  tickLblPos?: string;
  line?: OfficeChartLineStyle;
  majorGridlines?: boolean;
  minorGridlines?: boolean;
  majorGridlineStyle?: OfficeChartLineStyle;
  minorGridlineStyle?: OfficeChartLineStyle;
  labelFontSizePx?: number;
  labelColor?: string;
  labelFontFamily?: string;
}

export interface OfficeChartSeries {
  name: string;
  values: number[];
  color?: string;
  pointColors?: Array<string | undefined>;
  xValues?: number[];
  marker?: OfficeChartMarker;
  showLine?: boolean;
  lineWidthPx?: number;
  smooth?: boolean;
}

export interface OfficeChartModel {
  chartType: OfficeChartType;
  title?: string;
  categories: string[];
  series: OfficeChartSeries[];
  palette?: string[];
  showLegend?: boolean;
  legendPos?: "t" | "b" | "l" | "r" | "tr";
  plotBg?: string;
  chartBg?: string;
  chartBorder?: OfficeChartLineStyle;
  plotBorder?: OfficeChartLineStyle;
  defaultFontFamily?: string;
  defaultFontSizePx?: number;
  defaultTextColor?: string;
  xAxis?: OfficeChartAxis;
  yAxis?: OfficeChartAxis;
  scatterStyle?: string;
}
