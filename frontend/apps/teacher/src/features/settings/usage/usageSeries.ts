/**
 * 用量页的纯数据变换：`GET /usage/summary` → 筛选后的指标、按天堆叠的图表行、配色。
 *
 * 口径不在这里重新发明：全部模型时直接用服务端的 `totals`；筛选到某个模型时按服务端
 * `summarize_totals` 的同一公式从 `items` 重算（页数按模型去重后相加，每页成本 = 识题费用之和 ÷
 * 已定价页数之和，没有已定价调用时费用为 null）。
 */
import type { UsageProfileSummary, UsageSummary, UsageTotals } from "@jianti/api-client";

import { daysInMonth } from "./format";

export type UsageMetric = "tokens" | "cost";

export const ALL_PROFILES = "all";

/**
 * 按模型堆叠的配色令牌（09c §9.3）：Recharts 的 SVG 属性不认 CSS 变量，实际取色由 `useChartPalette()`
 * 通过 `useThemeColors()` 在运行时读出这些令牌对应的计算值——深色模式下自动跟着变，这里只列令牌名。
 */
export const CHART_COLOR_TOKENS = ["c-blue", "c-teal", "c-violet", "notice", "c-plum", "c-slate"] as const;

const DELETED_PREFIX = "deleted:";

export const DELETED_PROFILE_LABEL = "已删除的配置";

export function profileName(item: UsageProfileSummary): string {
  return item.deleted || item.displayName === null ? DELETED_PROFILE_LABEL : item.displayName;
}

/** 下拉与图例里的名字：已删除的配置彼此同名，带上模型名才分得开。 */
export function profileOptionLabel(item: UsageProfileSummary): string {
  return item.deleted || item.displayName === null ? `${DELETED_PROFILE_LABEL} · ${item.model}` : item.displayName;
}

/**
 * 按服务端返回的顺序分配颜色；只依赖完整列表，筛选与指标切换都不会让颜色跳变。
 * `palette` 必传（生产代码传 `useChartPalette()` 取到的运行时色值；测试可以传任意字符串数组）。
 */
export function colorMap(items: readonly UsageProfileSummary[], palette: readonly string[]): Map<string, string> {
  const colors = new Map<string, string>();
  items.forEach((item, index) => {
    colors.set(item.profileKey, palette[index % palette.length] ?? palette[0] ?? "");
  });
  return colors;
}

/** 选中的配置在这个月的汇总里不存在（换月后）时退回「全部模型」。 */
export function resolveFilter(items: readonly UsageProfileSummary[], filter: string): string {
  if (filter === ALL_PROFILES) return ALL_PROFILES;
  return items.some((item) => item.profileKey === filter) ? filter : ALL_PROFILES;
}

export function visibleItems(items: readonly UsageProfileSummary[], filter: string): UsageProfileSummary[] {
  return filter === ALL_PROFILES ? [...items] : items.filter((item) => item.profileKey === filter);
}

/**
 * 调用明细的 `modelProfileId` 参数。已删除配置的调用在库里没有 profile id，没法按配置筛，
 * 返回 `undefined`（明细显示全部模型）。`items` 为 null（汇总还在加载）时先按原样用选中的 key，
 * 免得汇总回来后明细再多打一次请求。
 */
export function recordsProfileFilter(items: readonly UsageProfileSummary[] | null, filter: string): string | undefined {
  const resolved = items ? resolveFilter(items, filter) : filter;
  if (resolved === ALL_PROFILES || resolved.startsWith(DELETED_PREFIX)) return undefined;
  const item = items?.find((candidate) => candidate.profileKey === resolved);
  return item?.deleted ? undefined : resolved;
}

function sumOptional(values: readonly (number | null)[]): number | null {
  const present = values.filter((value): value is number => value !== null);
  return present.length > 0 ? present.reduce((sum, value) => sum + value, 0) : null;
}

function sum(items: readonly UsageProfileSummary[], pick: (item: UsageProfileSummary) => number): number {
  return items.reduce((total, item) => total + pick(item), 0);
}

/** 服务端 `jianti_domains.billing.usage_summary.summarize_totals` 的前端镜像。 */
export function summarizeTotals(items: readonly UsageProfileSummary[]): UsageTotals {
  const pricedPages = sum(items, (item) => item.pricedPages);
  const pageCost = sum(items, (item) => item.pageCostCny);
  return {
    inputTokens: sum(items, (item) => item.inputTokens),
    outputTokens: sum(items, (item) => item.outputTokens),
    cachedInputTokens: sum(items, (item) => item.cachedInputTokens),
    cachedOutputTokens: sum(items, (item) => item.cachedOutputTokens),
    totalTokens: sum(items, (item) => item.totalTokens),
    callCount: sum(items, (item) => item.callCount),
    costCny: sumOptional(items.map((item) => item.costCny)),
    processedPages: sum(items, (item) => item.processedPages),
    pricedPages,
    averageCostPerPage: pricedPages > 0 ? pageCost / pricedPages : null,
    todayTokens: sum(items, (item) => item.todayTokens),
    todayCostCny: sumOptional(items.map((item) => item.todayCostCny)),
  };
}

export function filteredTotals(summary: UsageSummary, filter: string): UsageTotals {
  const resolved = resolveFilter(summary.items, filter);
  return resolved === ALL_PROFILES ? summary.totals : summarizeTotals(visibleItems(summary.items, resolved));
}

/** 该月每一天的 `YYYY-MM-DD`（服务端的 `daily` 只含有调用的日子，图表要补齐空白天）。 */
export function monthDates(month: string): string[] {
  return Array.from({ length: daysInMonth(month) }, (_, index) => `${month}-${String(index + 1).padStart(2, "0")}`);
}

/** Recharts 的 `dataKey` 会按 `.`/`[]` 解析路径，而已删除配置的 key 里带模型名（如 `gpt-4.1`），所以用合成 key。 */
export type SeriesDataKey = `s${number}`;

export interface ChartSeries {
  profileKey: string;
  dataKey: SeriesDataKey;
  label: string;
  color: string;
}

export type ChartRow = {
  day: number;
  date: string;
  total: number;
  /** 当天有调用但没有任何已定价调用的配置（费用柱按 0 画）。 */
  unpriced: string[];
} & { [key: SeriesDataKey]: number };

export interface ChartModel {
  series: ChartSeries[];
  rows: ChartRow[];
  maximum: number;
  /** 这个月（筛选后）有没有任何调用；没有时显示空状态。 */
  hasCalls: boolean;
  hasUnpriced: boolean;
}

export function buildChart(
  summary: UsageSummary,
  filter: string,
  metric: UsageMetric,
  colors: ReadonlyMap<string, string> = colorMap(summary.items, CHART_COLOR_TOKENS),
): ChartModel {
  const series: ChartSeries[] = visibleItems(summary.items, resolveFilter(summary.items, filter)).map(
    (item, index) => ({
      profileKey: item.profileKey,
      dataKey: `s${index}`,
      label: profileOptionLabel(item),
      color: colors.get(item.profileKey) ?? CHART_COLOR_TOKENS[0],
    }),
  );
  const byDate = new Map(summary.daily.map((day) => [day.date, day]));
  let maximum = 0;
  let hasCalls = false;
  let hasUnpriced = false;

  const rows = monthDates(summary.month).map((date, index) => {
    const points = new Map((byDate.get(date)?.items ?? []).map((point) => [point.profileKey, point]));
    const row = { day: index + 1, date, total: 0, unpriced: [] } as unknown as ChartRow;
    for (const entry of series) {
      const point = points.get(entry.profileKey);
      let value = 0;
      if (point) {
        if (point.callCount > 0 || point.tokens > 0) hasCalls = true;
        if (point.costCny === null && point.callCount > 0) {
          row.unpriced.push(entry.profileKey);
          hasUnpriced = true;
        }
        value = metric === "tokens" ? point.tokens : (point.costCny ?? 0);
      }
      row[entry.dataKey] = value;
      row.total += value;
    }
    maximum = Math.max(maximum, row.total);
    return row;
  });

  return { series, rows, maximum, hasCalls, hasUnpriced };
}

export function seriesValue(row: ChartRow, series: ChartSeries): number {
  return row[series.dataKey] ?? 0;
}

/** X 轴只标 1 号、每 5 天、月末，与旧图一致。 */
export function showDayTick(day: number, dayCount: number): boolean {
  return day === 1 || day === dayCount || day % 5 === 0;
}
