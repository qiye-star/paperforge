/**
 * 错题本的纯规则：筛选、排序、各题型计数、掌握进度。不碰 React，便于单测。
 */
import type { Mistake } from "@jianti/api-client";

export type MistakeType = Mistake["question"]["type"];
export type MistakeSource = Mistake["source"];
export type MistakeSort = "recent" | "count";

export interface MistakeFilter {
  /** `null` = 不限题型。 */
  type: MistakeType | null;
  /** `null` = 不限来源。 */
  source: MistakeSource | null;
}

export const NO_FILTER: MistakeFilter = { type: null, source: null };

/** 侧栏题型列表的固定顺序（只显示当前有题的）。 */
export const TYPE_ORDER: readonly MistakeType[] = ["single", "multiple", "fill", "answer"];

export function isFiltering(filter: MistakeFilter): boolean {
  return filter.type !== null || filter.source !== null;
}

export function applyFilter(items: readonly Mistake[], filter: MistakeFilter): Mistake[] {
  return items.filter(
    (item) =>
      (filter.type === null || item.question.type === filter.type) &&
      (filter.source === null || item.source === filter.source),
  );
}

/** 最近做错的在前，或错得最多的在前（同次数按最近做错）。返回新数组。 */
export function sortMistakes(items: readonly Mistake[], sort: MistakeSort): Mistake[] {
  const byRecent = (a: Mistake, b: Mistake) => b.lastWrongAt.localeCompare(a.lastWrongAt);
  return [...items].sort(sort === "count" ? (a, b) => b.wrongCount - a.wrongCount || byRecent(a, b) : byRecent);
}

/** 各题型的题数（按 `TYPE_ORDER`，只含数量 > 0 的）；来源筛选已生效时按它先筛一遍，让计数和列表对得上。 */
export function typeCounts(
  items: readonly Mistake[],
  source: MistakeSource | null,
): Array<{ type: MistakeType; count: number }> {
  const pool = applyFilter(items, { type: null, source });
  return TYPE_ORDER.map((type) => ({ type, count: pool.filter((item) => item.question.type === type).length })).filter(
    (entry) => entry.count > 0,
  );
}

export function sourceCounts(items: readonly Mistake[], type: MistakeType | null): Record<MistakeSource, number> {
  const pool = applyFilter(items, { type, source: null });
  return {
    assignment: pool.filter((item) => item.source === "assignment").length,
    practice: pool.filter((item) => item.source === "practice").length,
  };
}

/** 已掌握 / 全部（0~1）；一道都没有时是 0。 */
export function masteredRate(mastered: number, total: number): number {
  return total > 0 ? mastered / total : 0;
}
