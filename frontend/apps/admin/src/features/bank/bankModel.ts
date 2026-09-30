/**
 * 校本题库页的纯逻辑：选择状态、下架请求体、错误文案、贡献量条形、时间显示（docs/rebuild/14 §3.3）。
 * 错误只按 `ApiError.code` 分支，不匹配 `detail` 文案（frontend/CLAUDE.md 硬规则）。
 */
import { ApiError, type SchoolContribution, type TakedownRequest } from "@jianti/api-client";

export const PAGE_SIZE = 20;

/** 全选框三态：当前页的题 ids 与已选集合之间的关系。 */
export function selectionState(pageIds: readonly string[], selected: ReadonlySet<string>): boolean | "mixed" {
  if (pageIds.length === 0) return false;
  const hit = pageIds.filter((id) => selected.has(id)).length;
  if (hit === 0) return false;
  return hit === pageIds.length ? true : "mixed";
}

/** 勾选 / 取消当前页全部；不动其它页的选择。 */
export function togglePage(pageIds: readonly string[], selected: ReadonlySet<string>, on: boolean): Set<string> {
  const next = new Set(selected);
  for (const id of pageIds) {
    if (on) next.add(id);
    else next.delete(id);
  }
  return next;
}

export function toggleOne(selected: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/** 原因选填：空白不发；发出去的是去掉首尾空白后的文本。 */
export function takedownBody(ids: readonly string[], reason: string): TakedownRequest {
  const trimmed = reason.trim();
  return trimmed ? { questionIds: [...ids], reason: trimmed } : { questionIds: [...ids] };
}

const TAKEDOWN_ERRORS: Readonly<Record<string, string>> = {
  not_found: "有的题目已经不在校本库里（可能刚被下架），列表已刷新，请重新选择",
  validation_failed: "一次最多下架 200 道题，或原因过长，请调整后再试",
  forbidden: "当前账号没有下架校本题的权限",
};

export function describeTakedownError(error: unknown): string {
  if (!(error instanceof ApiError)) return "网络异常，请稍后重试";
  return TAKEDOWN_ERRORS[error.code] ?? `下架失败（${error.code}）`;
}

export interface ContributionBar {
  userId: string;
  name: string;
  shared: number;
  approved: number;
  /** 条长占最大共享量的百分比（0–100）；全员为 0 时都是 0。 */
  widthPercent: number;
  /** 共享 / 入库；入库为 0 时没有意义，返回 null（界面显示「—」，不是 0%）。 */
  shareRate: number | null;
}

/** 按共享量降序（同量按入库量、再按姓名），条长以最大共享量为满格。 */
export function contributionBars(items: readonly SchoolContribution[]): ContributionBar[] {
  const max = items.reduce((top, item) => Math.max(top, item.sharedCount), 0);
  return items
    .map((item) => ({
      userId: item.userId,
      name: item.displayName,
      shared: item.sharedCount,
      approved: item.approvedCount,
      widthPercent: max > 0 ? Math.round((item.sharedCount / max) * 100) : 0,
      shareRate: item.approvedCount > 0 ? item.sharedCount / item.approvedCount : null,
    }))
    .sort((a, b) => b.shared - a.shared || b.approved - a.approved || a.name.localeCompare(b.name, "zh-CN"));
}

export function percentText(rate: number | null): string {
  return rate === null ? "—" : `${Math.round(rate * 100)}%`;
}

const BEIJING = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** 北京时间「2026-09-30 10:05」；解析不了显示「—」。 */
export function sharedTimeText(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const parts = Object.fromEntries(BEIJING.formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}
