/**
 * 学校报表的纯逻辑（docs/rebuild/14 §3.4）：日期范围 → 查询参数、比率文案、热力图分级与单元格状态、分布图数据。
 *
 * 硬规则：**null 永远不是 0**。服务端在分母为 0（没有已评提交 / 没有布置）时给 `null`，界面写「暂无数据」（表格里
 * 用「—」也可以，但不能画成 0% 或零长度的「差」）。
 */
import type { DistributionBucket, SchoolMasteryCell, SchoolReportRange } from "@jianti/api-client";

export const NO_DATA_TEXT = "暂无数据";
/** 服务端没有给阈值时的兜底（与后端 `WEAK_RATE_THRESHOLD` 一致）。 */
export const DEFAULT_WEAK_THRESHOLD = 0.7;

/** 比率（0–1）→ 百分数文案；null → 「暂无数据」。 */
export function rateText(rate: number | null | undefined, digits = 1, empty: string = NO_DATA_TEXT): string {
  if (rate === null || rate === undefined || Number.isNaN(rate)) return empty;
  const value = (rate * 100).toFixed(digits);
  return `${digits > 0 ? String(Number(value)) : value}%`;
}

// ---- 日期范围 ----

export interface DateRange {
  /** `YYYY-MM-DD`（北京日期），空串 = 不限。 */
  from: string;
  to: string;
}

export const EMPTY_RANGE: DateRange = { from: "", to: "" };

const BEIJING_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });

/** 北京时间的今天（`YYYY-MM-DD`）。 */
export function beijingToday(now: Date = new Date()): string {
  return BEIJING_DAY.format(now);
}

export function shiftDays(day: string, delta: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

/** 「近 N 天」：含今天，共 N 个自然日。 */
export function lastDaysRange(days: number, now: Date = new Date()): DateRange {
  const today = beijingToday(now);
  return { from: shiftDays(today, -(days - 1)), to: today };
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 日期范围 → 后端的 `since`/`until`（作业创建时间的闭区间，无时区按 UTC 解释，所以这里显式带 +08:00）：
 * 起始取当天 00:00，截止取当天 23:59:59.999，选「到 9 月 30 日」就包含 30 日整天。非法日期当作没填。
 */
export function rangeQuery(range: DateRange): SchoolReportRange {
  const query: SchoolReportRange = {};
  if (DAY.test(range.from)) query.since = `${range.from}T00:00:00+08:00`;
  if (DAY.test(range.to)) query.until = `${range.to}T23:59:59.999+08:00`;
  return query;
}

/** 起止颠倒时给出提示（不请求）；空 / 单边不算错。 */
export function rangeProblem(range: DateRange): string | null {
  if (DAY.test(range.from) && DAY.test(range.to) && range.from > range.to) return "开始日期晚于结束日期";
  return null;
}

// ---- 热力图分级 ----

export interface HeatLevel {
  /** 该级的比率下界（含）；上一级到本级下界之间属于上一级。 */
  min: number;
  /** 主色（`--primary`）占比，其余是 `--surface`（`color-mix(in srgb, …)`）。 */
  mix: number;
  /** 文字色取哪个令牌：浅底用 `text`，深底用 `surface`（深浅色模式下都取反差色）。 */
  fg: "text" | "surface";
}

/**
 * 5 级顺序色阶（越深掌握越好）。占比刻意避开「前景与背景都到不了 4.5:1」的中间亮度带：
 * 浅色模式 8/24/42/54 用 `--text`，90 用 `--surface`；深色模式同一组占比也各自落在合规一侧
 * （由 `reportsModel.test.ts` 按 `tokens.css` 的真实令牌值逐级验算 ≥ 4.5:1，改数值必须跑测试）。
 */
export const HEAT_LEVELS: readonly HeatLevel[] = [
  { min: 0, mix: 8, fg: "text" },
  { min: 0.5, mix: 24, fg: "text" },
  { min: 0.7, mix: 42, fg: "text" },
  { min: 0.8, mix: 54, fg: "text" },
  { min: 0.9, mix: 90, fg: "surface" },
];

/** 比率 → 色阶下标 0–4；null / 非数字 → null（无数据，画成斜纹空格，不进任何一级）。 */
export function heatLevelIndex(rate: number | null | undefined): number | null {
  if (rate === null || rate === undefined || Number.isNaN(rate)) return null;
  let index = 0;
  for (let i = 0; i < HEAT_LEVELS.length; i += 1) {
    if (rate >= HEAT_LEVELS[i]!.min) index = i;
  }
  return index;
}

export interface HeatCellInfo {
  kind: "empty" | "value";
  /** 色阶下标；empty 为 null。 */
  level: number | null;
  /** 格内文字：`55%` 或空。 */
  label: string;
  /** 低于阈值：画一圈克制的「需要老师处理」环。 */
  weak: boolean;
  /** 悬停提示 / 读屏文字。 */
  title: string;
}

export function isWeakCell(cell: Pick<SchoolMasteryCell, "rate" | "weak">, threshold: number = DEFAULT_WEAK_THRESHOLD): boolean {
  if (cell.rate === null || Number.isNaN(cell.rate)) return false;
  return cell.weak || cell.rate < threshold;
}

export function heatCellInfo(className: string, cell: SchoolMasteryCell, threshold: number = DEFAULT_WEAK_THRESHOLD): HeatCellInfo {
  if (cell.rate === null) {
    return { kind: "empty", level: null, label: "", weak: false, title: `${className} · ${cell.tag}：${NO_DATA_TEXT}` };
  }
  const weak = isWeakCell(cell, threshold);
  const detail = cell.maximum > 0 ? `（得 ${cell.earned} / 满 ${cell.maximum} 分）` : "";
  return {
    kind: "value",
    level: heatLevelIndex(cell.rate),
    label: rateText(cell.rate, 0),
    weak,
    title: `${className} · ${cell.tag}：得分率 ${rateText(cell.rate, 1)}${detail}${weak ? "，低于薄弱线，需要任课教师关注" : ""}`,
  };
}

/** 一行里按 `tags` 顺序取格；服务端漏了某列时补成无数据（不是 0）。 */
export function alignRow(tags: readonly string[], cells: readonly SchoolMasteryCell[]): SchoolMasteryCell[] {
  const byTag = new Map(cells.map((cell) => [cell.tag, cell]));
  return tags.map((tag) => byTag.get(tag) ?? { tag, rate: null, earned: 0, maximum: 0, weak: false });
}

// ---- 分布图 ----

export interface DistributionDatum {
  label: string;
  count: number;
}

export function distributionData(buckets: readonly DistributionBucket[]): DistributionDatum[] {
  return [...buckets].sort((a, b) => a.lower - b.lower).map((bucket) => ({ label: bucket.label, count: bucket.count }));
}

/** 所有桶都是 0 = 还没有已评提交：画「暂无数据」而不是五根零高度的柱。 */
export function distributionIsEmpty(buckets: readonly DistributionBucket[]): boolean {
  return buckets.every((bucket) => bucket.count === 0);
}
