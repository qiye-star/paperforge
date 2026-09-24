/**
 * 图片选项的几何归组——docs/rebuild/08b §4.4。纯几何规则，不调模型：同页、x 对齐、
 * y 近似等距、尺寸相近、数量 2~8，五条全部满足才判定为一组图片选项，按从上到下的
 * 顺序映射 A/B/C/D……
 *
 * 归组结果是**假设**，不是最终结论——08b 文档原话：「交给视觉模型确认」。本模块只产出
 * 候选分组，是否真的是图片选项、字母顺序对不对，由视觉路径读图确认或否决
 * （见 08b 文档 §6.3 图片维度的四项裁决）。
 *
 * 输入坐标沿用 `extractImages.ts` 的约定：0-100 百分比、原点左上——「x 对齐：最大 x 差
 * ≤ 页宽的 2%」在这套坐标系下就是「≤ 2 个百分点」，不需要再乘回真实页宽。
 */

import type { PercentBox } from "./extractImages";

export interface OptionCandidate {
  imageId: string;
  pageNumber: number;
  box: PercentBox;
}

export interface OptionGroup {
  /** 按从上到下顺序排列，与 `optionKeys` 一一对应。 */
  images: OptionCandidate[];
  /** A/B/C/D……与 `images` 同序——`images[i]` 对应 `optionKeys[i]`。 */
  optionKeys: string[];
}

/** x 对齐：最大 x 差 ≤ 页宽的这个比例（已经是百分比坐标，直接当百分点用）。 */
const X_ALIGNMENT_MAX_DIFF_PERCENT = 2;

/** y 近似等距：相邻间距的标准差 ≤ 均值的这个比例。 */
const Y_SPACING_STDDEV_RATIO = 0.25;

/** 尺寸相近：面积极差 ≤ 均值的这个比例。 */
const AREA_RANGE_RATIO = 0.6;

const MIN_GROUP_SIZE = 2;
const MAX_GROUP_SIZE = 8;

const OPTION_LETTERS = "ABCDEFGH";

function mean(values: readonly number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function stddev(values: readonly number[], avg: number): number {
  return Math.sqrt(mean(values.map((v) => (v - avg) ** 2)));
}

/** 五条规则里除「同页」「数量 2~8」之外的三条几何判据——调用方已经保证同页、
 * 数量在范围内（见 `findGroupsInSortedCandidates` 的窗口大小限制）。 */
function satisfiesGeometry(candidates: readonly OptionCandidate[]): boolean {
  const xs = candidates.map((c) => c.box.x);
  if (Math.max(...xs) - Math.min(...xs) > X_ALIGNMENT_MAX_DIFF_PERCENT) return false;

  // candidates 已经按 y 升序传入（见调用方），相邻间距直接算，不需要重新排序。
  const gaps: number[] = [];
  for (let i = 1; i < candidates.length; i++) {
    const prev = candidates[i - 1];
    const curr = candidates[i];
    if (prev && curr) gaps.push(curr.box.y - prev.box.y);
  }
  if (gaps.length > 0) {
    const gapMean = mean(gaps);
    if (gapMean <= 0 || stddev(gaps, gapMean) > gapMean * Y_SPACING_STDDEV_RATIO) return false;
  }

  const areas = candidates.map((c) => c.box.width * c.box.height);
  const areaMean = mean(areas);
  if (areaMean <= 0 || Math.max(...areas) - Math.min(...areas) > areaMean * AREA_RANGE_RATIO) return false;

  return true;
}

/**
 * 在已经按 y 升序排好的同页候选图片里贪心找组：从每个起点尝试从大到小的窗口大小
 * （8 到 2），命中第一个满足几何判据的窗口就确定为一组，不再往回缩小；这个窗口消耗掉的
 * 图片不会再参与后续分组。找不到任何满足条件的窗口时，当前起点的图片判定为不属于任何
 * 选项组，起点后移一位继续尝试——这正是「前几张图是题干配图、后几张才是选项」这类
 * 真实版式（08b 文档 §4.4 实测例子）需要的行为：前导的不匹配图片被跳过，不会拖累
 * 后面本该成组的图片。
 */
function findGroupsInSortedCandidates(sorted: readonly OptionCandidate[]): OptionGroup[] {
  const groups: OptionGroup[] = [];
  let start = 0;
  while (start < sorted.length) {
    let matched: OptionCandidate[] | null = null;
    const maxSize = Math.min(MAX_GROUP_SIZE, sorted.length - start);
    for (let size = maxSize; size >= MIN_GROUP_SIZE; size--) {
      const window = sorted.slice(start, start + size);
      if (satisfiesGeometry(window)) {
        matched = window;
        break;
      }
    }
    if (matched) {
      groups.push({
        images: matched,
        optionKeys: matched.map((_, index) => OPTION_LETTERS[index] ?? String(index)),
      });
      start += matched.length;
    } else {
      start += 1;
    }
  }
  return groups;
}

/**
 * 按 x 对齐阈值把同页候选图片聚成若干簇——两组选项并排出现在同一页（比如同一页上
 * 相邻两道小题各自的图片选项）时，如果不先按 x 分开，直接按 y 排序找连续窗口会把两组
 * 交错的图片焊在一起，任何窗口都通不过 x 对齐检查，两组全部找不出来。簇内部仍按 x
 * 升序排列——分组阈值与几何判据里的「x 对齐」用同一个常量，两处对「多近算对齐」的
 * 理解必须一致。
 */
function clusterByX(candidates: readonly OptionCandidate[]): OptionCandidate[][] {
  const sorted = [...candidates].sort((a, b) => a.box.x - b.box.x);
  const clusters: OptionCandidate[][] = [];
  for (const candidate of sorted) {
    const current = clusters.at(-1);
    const anchor = current?.[0];
    if (current && anchor && candidate.box.x - anchor.box.x <= X_ALIGNMENT_MAX_DIFF_PERCENT) {
      current.push(candidate);
      continue;
    }
    clusters.push([candidate]);
  }
  return clusters;
}

/**
 * 顶层入口：按页分组 → 按 x 对齐分簇 → 簇内按 y 升序寻找满足几何判据的图片选项候选组。
 * 数量不足 2 或超过 8 的候选集合永远不会成组（`findGroupsInSortedCandidates` 的窗口
 * 大小天然限制在 `[MIN_GROUP_SIZE, MAX_GROUP_SIZE]`）。
 */
export function groupOptions(candidates: readonly OptionCandidate[]): OptionGroup[] {
  const byPage = new Map<number, OptionCandidate[]>();
  for (const candidate of candidates) {
    const bucket = byPage.get(candidate.pageNumber);
    if (bucket) bucket.push(candidate);
    else byPage.set(candidate.pageNumber, [candidate]);
  }

  const groups: OptionGroup[] = [];
  for (const pageCandidates of byPage.values()) {
    for (const cluster of clusterByX(pageCandidates)) {
      const sortedByY = [...cluster].sort((a, b) => a.box.y - b.box.y);
      groups.push(...findGroupsInSortedCandidates(sortedByY));
    }
  }
  return groups;
}
