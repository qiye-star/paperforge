/**
 * 模型配置与用量两页共用的格式化 / 解析工具（docs/rebuild/10c）。价格一律是「人民币 / 百万 Token」。
 */
import type { ModelProtocol } from "@jianti/api-client";

export const PROTOCOL_LABELS: Readonly<Record<ModelProtocol, string>> = {
  "openai-chat-completions": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
};

export const PROTOCOL_OPTIONS: readonly ModelProtocol[] = [
  "openai-chat-completions",
  "openai-responses",
  "anthropic-messages",
];

export const DEFAULT_TIMEOUT_SECONDS = 90;
export const TIMEOUT_MIN_SECONDS = 1;
export const TIMEOUT_MAX_SECONDS = 600;

/** 最多保留 4 位小数并去掉尾随 0：`18` → "18"，`1.08000001` → "1.08"。 */
export function formatPriceNumber(value: number): string {
  return String(Number(value.toFixed(4)));
}

export function priceText(value: number | null): string {
  return value === null ? "—" : `¥${formatPriceNumber(value)}/1M`;
}

/** 缓存价留空时后端按普通输入/输出价计费——卡片上照实说出来，而不是显示一个「—」。 */
export function cachedPriceText(value: number | null, fallback: "输入" | "输出"): string {
  return value === null ? `按${fallback}价` : priceText(value);
}

/** 已保存价格 → 输入框文本。不做四舍五入：输入框必须原样显示已存的值，否则「没改动」也会被当成改动。 */
export function priceInputValue(value: number | null): string {
  return value === null ? "" : String(value);
}

export type ParsedValue<T> = { ok: true; value: T } | { ok: false; error: string };

/** 空白 → `null`（清空）；非数字、负数 → 错误。 */
export function parsePriceInput(text: string): ParsedValue<number | null> {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: true, value: null };
  const value = Number(trimmed);
  if (!Number.isFinite(value)) return { ok: false, error: "请输入数字" };
  if (value < 0) return { ok: false, error: "价格不能为负数" };
  return { ok: true, value };
}

export function msToSeconds(ms: number): number {
  return Math.round(ms / 1000);
}

export function secondsToMs(seconds: number): number {
  return Math.round(seconds * 1000);
}

export function parseTimeoutSeconds(text: string): ParsedValue<number> {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return { ok: false, error: "请填写整数秒数" };
  const value = Number(trimmed);
  if (value < TIMEOUT_MIN_SECONDS || value > TIMEOUT_MAX_SECONDS) {
    return { ok: false, error: `超时需在 ${TIMEOUT_MIN_SECONDS}–${TIMEOUT_MAX_SECONDS} 秒之间` };
  }
  return { ok: true, value };
}

/** 上下文长度：`131072` → "128K"，`128000` → "128K"，`1048576` → "1M"，`2000000` → "2M"。 */
export function contextWindowText(tokens: number): string {
  if (tokens >= 1024 * 1024 && tokens % (1024 * 1024) === 0) return `${tokens / (1024 * 1024)}M`;
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  if (tokens % 1000 === 0) return `${tokens / 1000}K`;
  if (tokens % 1024 === 0) return `${tokens / 1024}K`;
  return `${Math.round(tokens / 1000)}K`;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** ISO 时间 → 本地 `YYYY-MM-DD`；无法解析时原样返回。 */
export function dateText(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** ISO 时间 → 本地 `YYYY-MM-DD HH:mm`；无法解析时原样返回。 */
export function dateTimeText(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${dateText(iso)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
