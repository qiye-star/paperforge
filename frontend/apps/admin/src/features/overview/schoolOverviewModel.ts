/** 校管概览的纯逻辑：百分比格式化（null → 暂无数据）、薄弱知识点 Top、配额状态汇总。 */
import type { QuotaPeriodStatus, SchoolWeakTag } from "@jianti/api-client";

export const NO_DATA = "暂无数据";

/** 0~1 的比率 → `83.3%`；null / 非有限数 → 「暂无数据」（绝不写 0%）。 */
export function formatPercent(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return NO_DATA;
  return `${(rate * 100).toFixed(1)}%`;
}

/** 得分率最低的前 N 个知识点；没有得分率（null）的不参与排名。 */
export function weakTagsTop(tags: readonly SchoolWeakTag[], limit = 5): SchoolWeakTag[] {
  return tags
    .filter((tag) => tag.rate !== null)
    .sort((a, b) => (a.rate as number) - (b.rate as number))
    .slice(0, limit);
}

export interface QuotaSummary {
  value: string;
  hint?: string;
  warn: boolean;
}

/** 配额状态：正在阻断 → 已暂停；有告警 → 接近上限；有配额且无告警 → 正常；没有配额记录 → 不限。 */
export function quotaSummary(quotas: readonly QuotaPeriodStatus[] | undefined, isError: boolean, isPending: boolean): QuotaSummary {
  if (isError) return { value: "读取失败", warn: false };
  if (isPending || !quotas) return { value: "—", warn: false };
  if (quotas.some((quota) => quota.breaches.some((breach) => breach.blocking))) {
    return { value: "已暂停", hint: "额度用尽，识题与变式暂停；请联系平台运营", warn: true };
  }
  if (quotas.some((quota) => quota.breaches.length > 0)) return { value: "接近上限", hint: "已超出提醒线", warn: true };
  return { value: quotas.length === 0 ? "不限" : "正常", warn: false };
}
