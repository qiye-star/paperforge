/**
 * 用量/账单的数字、金额、日期格式化。**从教师端 `features/settings/usage/format.ts` 复制的最小子集**
 * （教师端是 app，admin 不得 import 它；纯函数还不足以立即提升进 @jianti/domain，故先复制，后续统一提升）。
 * 日期一律按北京时间，与服务端 `Asia/Shanghai` 计账口径一致。
 */
const BEIJING_TZ = "Asia/Shanghai";

const integerFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const oneDecimalFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
const moneyFormats = {
  2: new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  4: new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 4, maximumFractionDigits: 4 }),
} as const;
const axisMoneyFormats = {
  2: new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 }),
  4: new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 4 }),
} as const;

export const UNPRICED_TEXT = "未定价";

function part(parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): string {
  return parts.find((item) => item.type === type)?.value ?? "";
}

/** 北京时间的当前月份 `YYYY-MM`。 */
export function beijingMonth(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: BEIJING_TZ, year: "numeric", month: "2-digit" }).formatToParts(now);
  return `${part(parts, "year")}-${part(parts, "month")}`;
}

export function shiftMonth(month: string, delta: number): string {
  const [year = "0", monthNumber = "1"] = month.split("-");
  const index = Number(year) * 12 + (Number(monthNumber) - 1) + delta;
  const nextYear = Math.floor(index / 12);
  return `${String(nextYear).padStart(4, "0")}-${String(index - nextYear * 12 + 1).padStart(2, "0")}`;
}

export function monthLabel(month: string): string {
  const [year = "0", monthNumber = "1"] = month.split("-");
  return `${Number(year)}年${Number(monthNumber)}月`;
}

/** 千分位整数：`31200000` → `31,200,000`（固定英文千分位，不随浏览器语言变）。 */
export function exactNumber(value: number): string {
  return integerFormat.format(value);
}

/** 大数折成「万/亿」，十万以下保留千分位原值。 */
export function compactNumber(value: number): string {
  const magnitude = Math.abs(value);
  if (magnitude >= 100_000_000) return `${oneDecimalFormat.format(value / 100_000_000)} 亿`;
  if (magnitude >= 100_000) return `${oneDecimalFormat.format(value / 10_000)} 万`;
  return exactNumber(value);
}

/** 人民币。`null` = 没有任何已定价的调用，与 0 元不是一回事，所以显示「未定价」，绝不写成 0 或「-」。 */
export function money(value: number | null): string {
  if (value === null) return UNPRICED_TEXT;
  if (value === 0) return "¥0.00";
  return `¥${moneyFormats[Math.abs(value) < 1 ? 4 : 2].format(value)}`;
}

export function axisMoney(value: number): string {
  if (value === 0) return "¥0";
  return `¥${axisMoneyFormats[Math.abs(value) < 1 ? 4 : 2].format(value)}`;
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

/** 北京时间 `9月27日 00:00`（配额重置时间）。 */
export function beijingDateTimeLabel(iso: string): string {
  const parts = beijingParts(iso);
  if (!parts) return "—";
  return `${Number(part(parts, "month"))}月${Number(part(parts, "day"))}日 ${part(parts, "hour")}:${part(parts, "minute")}`;
}

/** 调用明细的时间列：`09-26 14:03`。 */
export function recordTime(iso: string): string {
  const parts = beijingParts(iso);
  if (!parts) return "—";
  return `${part(parts, "month")}-${part(parts, "day")} ${part(parts, "hour")}:${part(parts, "minute")}`;
}

export const PURPOSE_LABELS: Record<string, string> = {
  page_extraction: "识题",
  variation_generation: "变式生成",
  variation_review: "变式审校",
  submission_grading: "批改",
  connection_test: "连接测试",
  tagging: "学科与标签",
};

export function purposeLabel(purpose: string): string {
  return PURPOSE_LABELS[purpose] ?? purpose;
}
