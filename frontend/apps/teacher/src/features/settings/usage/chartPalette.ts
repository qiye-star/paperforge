/**
 * 用量图表的系列配色（09c §9.3）：`useThemeColors()` 在运行时读出 `CHART_COLOR_TOKENS` 对应的计算值，
 * 深色模式下自动跟着变。返回值本身是系列色数组（`colorMap(items, palette)` 直接吃），额外挂
 * `text3` / `line2` 两个字段给坐标轴刻度文字与网格线用（Recharts 的 SVG 属性不认 CSS 变量）。
 */
import { useThemeColors } from "@jianti/ui";

import { CHART_COLOR_TOKENS } from "./usageSeries";

export type ChartPalette = readonly string[] & { text3: string; line2: string; cursor: string };

const AXIS_TOKENS = ["text-3", "line-2", "primary"] as const;

export function useChartPalette(): ChartPalette {
  const colors = useThemeColors([...CHART_COLOR_TOKENS, ...AXIS_TOKENS] as const);
  const series = CHART_COLOR_TOKENS.map((token) => colors[token]);
  return Object.assign(series, {
    text3: colors["text-3"],
    line2: colors["line-2"],
    // Recharts 把 cursor 的 fill 直接写进 SVG 属性，不会解析 CSS 变量，只能给一个算好的颜色字符串。
    cursor: `color-mix(in srgb, ${colors.primary} 6%, transparent)`,
  });
}
