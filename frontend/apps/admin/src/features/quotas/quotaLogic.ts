/**
 * 配额页的纯逻辑：使用率与告警级别、表单校验、服务端错误码映射。
 * 规则（docs/rebuild/14 §2.3）：限额留空 = 不限（`null`）；否则必须是 ≥ 0 的整数；
 * 琥珀 = 已用 ≥ 80% 或超额但只告警；红圈只给「当前正在阻断的租户」。
 */
import { ApiError, type PlatformQuota, type QuotaOnExceed, type QuotaPeriod, type TenantQuotaIn } from "@jianti/api-client";

export type LimitKey = "maxPages" | "maxInputTokens" | "maxOutputTokens" | "maxVariations";
export type UsedKey = "pages" | "inputTokens" | "outputTokens" | "variations";

export interface QuotaMetric {
  limit: LimitKey;
  used: UsedKey;
  label: string;
  unit: string;
}

/** 表格与表单共用的四项指标（顺序即列顺序）。 */
export const QUOTA_METRICS: readonly QuotaMetric[] = [
  { limit: "maxPages", used: "pages", label: "识题页数", unit: "页" },
  { limit: "maxInputTokens", used: "inputTokens", label: "输入 Token", unit: "" },
  { limit: "maxVariations", used: "variations", label: "变式题数", unit: "题" },
  { limit: "maxOutputTokens", used: "outputTokens", label: "输出 Token", unit: "" },
];

export const NEAR_LIMIT_RATIO = 0.8;

export const PERIOD_LABELS: Record<QuotaPeriod, string> = { day: "每日", month: "每月" };
export const ON_EXCEED_LABELS: Record<QuotaOnExceed, string> = { block: "阻断", warn: "仅告警" };

export type QuotaLevel = "unlimited" | "ok" | "near" | "over";

interface BreachLike {
  limitName: string;
  blocking: boolean;
}

/** 服务端 breach 的 `limitName` 可能是 `max_pages`，与 camelCase 键按去下划线小写比对。 */
export function sameLimit(limitName: string, key: string): boolean {
  const normalize = (value: string) => value.replace(/_/g, "").toLowerCase();
  return normalize(limitName) === normalize(key);
}

/** 使用率 0~100（封顶）。无上限 → 0；上限为 0 → 100。 */
export function usagePercent(used: number, limit: number | null): number {
  if (limit === null) return 0;
  if (limit <= 0) return 100;
  return Math.min(100, (used / limit) * 100);
}

/** 级别：无上限 unlimited；服务端判定超额 over；已用 ≥ 80% near；否则 ok。 */
export function quotaLevel(used: number, limit: number | null, breached: boolean): QuotaLevel {
  if (limit === null) return "unlimited";
  if (breached) return "over";
  if (limit > 0 && used / limit >= NEAR_LIMIT_RATIO) return "near";
  return "ok";
}

export function metricBreach<B extends BreachLike>(breaches: readonly B[], metric: QuotaMetric): B | undefined {
  return breaches.find((item) => sameLimit(item.limitName, metric.limit));
}

/** 该租户此刻是否正被阻断：超额且超额行为是「阻断」（服务端 `blocking`）。 */
export function isBlockingNow(quota: Pick<PlatformQuota, "breaches" | "onExceed">): boolean {
  return quota.onExceed === "block" && quota.breaches.some((breach) => breach.blocking);
}

/** 是否有琥珀级提醒：没在阻断，但超额（仅告警）或任一指标 ≥ 80%。 */
export function hasNotice(quota: Pick<PlatformQuota, "breaches" | "onExceed" | "limits" | "used">): boolean {
  if (isBlockingNow(quota)) return false;
  if (quota.breaches.length > 0) return true;
  return QUOTA_METRICS.some((metric) => quotaLevel(quota.used[metric.used], quota.limits[metric.limit], false) === "near");
}

// ───────── 表单 ─────────

export interface QuotaFormState {
  period: QuotaPeriod;
  onExceed: QuotaOnExceed;
  /** 输入框原文；空串 = 不限。 */
  limits: Record<LimitKey, string>;
}

export type QuotaFormErrors = Partial<Record<LimitKey, string>>;

export const LIMIT_INVALID_TEXT = "请输入不小于 0 的整数，留空表示不限";

/** 解析一个限额输入：空 → null（不限）；千分位逗号/空白忽略；非「非负整数」→ undefined。 */
export function parseLimit(text: string): number | null | undefined {
  const cleaned = text.replace(/[,，\s]/g, "");
  if (cleaned === "") return null;
  if (!/^\d+$/.test(cleaned)) return undefined;
  const value = Number(cleaned);
  return Number.isSafeInteger(value) ? value : undefined;
}

export function emptyQuotaForm(period: QuotaPeriod = "month"): QuotaFormState {
  return { period, onExceed: "block", limits: { maxPages: "", maxInputTokens: "", maxOutputTokens: "", maxVariations: "" } };
}

export function formFromQuota(quota: Pick<PlatformQuota, "period" | "onExceed" | "limits">): QuotaFormState {
  const text = (value: number | null) => (value === null ? "" : String(value));
  return {
    period: quota.period,
    onExceed: quota.onExceed,
    limits: {
      maxPages: text(quota.limits.maxPages),
      maxInputTokens: text(quota.limits.maxInputTokens),
      maxOutputTokens: text(quota.limits.maxOutputTokens),
      maxVariations: text(quota.limits.maxVariations),
    },
  };
}

/** 校验并组装请求体；有任何错误则 `body` 为 null。 */
export function validateQuotaForm(form: QuotaFormState): { errors: QuotaFormErrors; body: TenantQuotaIn | null } {
  const errors: QuotaFormErrors = {};
  const parsed: Partial<Record<LimitKey, number | null>> = {};
  for (const metric of QUOTA_METRICS) {
    const value = parseLimit(form.limits[metric.limit]);
    if (value === undefined) errors[metric.limit] = LIMIT_INVALID_TEXT;
    else parsed[metric.limit] = value;
  }
  if (Object.keys(errors).length > 0) return { errors, body: null };
  return {
    errors,
    body: {
      maxPages: parsed.maxPages ?? null,
      maxInputTokens: parsed.maxInputTokens ?? null,
      maxOutputTokens: parsed.maxOutputTokens ?? null,
      maxVariations: parsed.maxVariations ?? null,
      onExceed: form.onExceed,
    },
  };
}

/** 保存失败的文案：只按 `error.code` 分支，不匹配 detail。 */
export function quotaSaveErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return "网络异常，配额没有保存，请稍后重试。";
  switch (error.code) {
    case "validation_failed":
      return "服务端拒绝了这组限额：限额必须是不小于 0 的整数，留空表示不限。";
    case "not_found":
      return "租户不存在或已被删除，请刷新列表后再试。";
    case "forbidden":
    case "unauthenticated":
      return "当前账号没有设置配额的权限，请重新登录运营账号。";
    default:
      return `配额没有保存：${error.detail}`;
  }
}

export function quotaDeleteErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.code === "not_found") return "这条配额已经不存在，请刷新列表。";
  if (error instanceof ApiError && (error.code === "forbidden" || error.code === "unauthenticated")) {
    return "当前账号没有删除配额的权限。";
  }
  return "配额没有删除，请稍后重试。";
}
