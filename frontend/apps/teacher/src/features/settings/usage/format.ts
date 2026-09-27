/**
 * 用量页专用的数字/金额/日期格式化。日期一律按北京时间（与服务端 `Asia/Shanghai` 计账口径一致），
 * 不用浏览器本地时区——否则海外或时区设置错误的机器会把月份边界挪走。
 */
import type { UsagePurpose } from "@jianti/api-client";

const BEIJING_TZ = "Asia/Shanghai";

const integerFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 });
const oneDecimalFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
const moneyFormats = {
  2: new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  4: new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 4, maximumFractionDigits: 4 }),
} as const;

function part(parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): string {
  return parts.find((item) => item.type === type)?.value ?? "";
}

/** 北京时间的当前月份 `YYYY-MM`（月份步进器的默认值与上限）。 */
export function beijingMonth(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: BEIJING_TZ,
    year: "numeric",
    month: "2-digit",
  }).formatToParts(now);
  return `${part(parts, "year")}-${part(parts, "month")}`;
}

export function parseMonth(month: string): { year: number; month: number } {
  const [year = "0", monthNumber = "1"] = month.split("-");
  return { year: Number(year), month: Number(monthNumber) };
}

export function shiftMonth(month: string, delta: number): string {
  const parsed = parseMonth(month);
  const index = parsed.year * 12 + (parsed.month - 1) + delta;
  const year = Math.floor(index / 12);
  const monthNumber = index - year * 12 + 1;
  return `${String(year).padStart(4, "0")}-${String(monthNumber).padStart(2, "0")}`;
}

export function monthLabel(month: string): string {
  const parsed = parseMonth(month);
  return `${parsed.year}年${parsed.month}月`;
}

export function daysInMonth(month: string): number {
  const parsed = parseMonth(month);
  return new Date(Date.UTC(parsed.year, parsed.month, 0)).getUTCDate();
}

/** `2026-09-26` → `9月26日`。 */
export function dayLabel(date: string): string {
  const [, monthNumber = "1", day = "1"] = date.split("-");
  return `${Number(monthNumber)}月${Number(day)}日`;
}

export function exactNumber(value: number): string {
  return integerFormat.format(value);
}

/** 大数折成「万/亿」：`1234567` → `123.5 万`；十万以下保留千分位原值。 */
export function compactNumber(value: number): string {
  const magnitude = Math.abs(value);
  if (magnitude >= 100_000_000) return `${oneDecimalFormat.format(value / 100_000_000)} 亿`;
  if (magnitude >= 100_000) return `${oneDecimalFormat.format(value / 10_000)} 万`;
  return exactNumber(value);
}

/** 坐标轴刻度：整根轴按最大值统一用一个单位，避免同一根轴上「16 万」与「80,000」混排。 */
export function axisNumber(value: number, maximum: number): string {
  if (value === 0) return "0";
  if (maximum >= 100_000_000) return `${oneDecimalFormat.format(value / 100_000_000)} 亿`;
  if (maximum >= 10_000) return `${oneDecimalFormat.format(value / 10_000)} 万`;
  return exactNumber(value);
}

const axisMoneyFormats = {
  2: new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 }),
  4: new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 4 }),
} as const;

/** 坐标轴上的金额不补零：`¥0.45` 而不是 `¥0.4500`。 */
export function axisMoney(value: number): string {
  if (value === 0) return "¥0";
  return `¥${axisMoneyFormats[Math.abs(value) < 1 ? 4 : 2].format(value)}`;
}

export function tokenText(value: number): string {
  return `${exactNumber(value)} Token`;
}

/**
 * 人民币金额。`null` 表示"没有任何已定价的调用"，与 0 元不是一回事，所以单独给一句文案；
 * 不足 1 元保留 4 位小数（单页成本常在几分钱以内）。
 */
export function money(value: number | null, unpriced = "未定价"): string {
  if (value === null) return unpriced;
  if (value === 0) return "¥0.00";
  const digits = Math.abs(value) < 1 ? 4 : 2;
  return `¥${moneyFormats[digits].format(value)}`;
}

const dateTimeFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: BEIJING_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function beijingParts(iso: string): Intl.DateTimeFormatPart[] | null {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : dateTimeFormat.formatToParts(date);
}

/** 调用明细的时间列：北京时间 `09-26 14:03`（明细已按月份筛选，不再重复年份）。 */
export function recordTime(iso: string): string {
  const parts = beijingParts(iso);
  if (!parts) return "—";
  return `${part(parts, "month")}-${part(parts, "day")} ${part(parts, "hour")}:${part(parts, "minute")}`;
}

/** 配额窗口边界：北京时间 `9月27日 00:00`。 */
export function beijingDateTimeLabel(iso: string): string {
  const parts = beijingParts(iso);
  if (!parts) return "—";
  return `${Number(part(parts, "month"))}月${Number(part(parts, "day"))}日 ${part(parts, "hour")}:${part(parts, "minute")}`;
}

export const PURPOSE_LABELS: Record<UsagePurpose, string> = {
  page_extraction: "识题",
  variation_generation: "变式生成",
  variation_review: "变式审校",
  submission_grading: "批改",
  connection_test: "连接测试",
  // docs/rebuild/10d §四：识题之后的学科判定 + 知识点标签分类。
  tagging: "学科与标签",
};

export const PURPOSE_OPTIONS = Object.keys(PURPOSE_LABELS) as UsagePurpose[];

export function purposeLabel(purpose: UsagePurpose): string {
  return PURPOSE_LABELS[purpose] ?? purpose;
}
