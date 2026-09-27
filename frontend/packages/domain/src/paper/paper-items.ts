// 组卷条目的纯操作（docs/rebuild/12 §4.4，R4/R7/R21）。reducer 与智能补齐落地共用。

import type { QuestionType } from "../question-types";
import type { PaperSectionSettings } from "./paper-presets";

export type DraftItem = { questionId: string; sectionId: string; score: number };

export type ItemMeta = { type: QuestionType; materialId: string | null; materialOrder: number | null };

/** R4：该题在板块内的序号（0-based）对应 `scoreSequence` 的初始分，取不到时落回 `defaultScore`。 */
export function initialScore(section: PaperSectionSettings, indexInSection: number): number {
  return section.scoreSequence[indexInSection] ?? section.defaultScore;
}

/** 第一个接受该题型的板块，一个都不接受时落回最后一个板块。 */
export function sectionForType(sections: PaperSectionSettings[], type: QuestionType): string {
  const match = sections.find((section) => section.acceptedTypes.includes(type));
  return (match ?? sections[sections.length - 1]!).id;
}

function unitRange(items: DraftItem[], index: number, metaOf: (id: string) => ItemMeta): [number, number] {
  const materialId = metaOf(items[index]!.questionId).materialId;
  if (!materialId) return [index, index + 1];
  let start = index;
  let end = index + 1;
  while (start > 0 && metaOf(items[start - 1]!.questionId).materialId === materialId) start -= 1;
  while (end < items.length && metaOf(items[end]!.questionId).materialId === materialId) end += 1;
  return [start, end];
}

function sectionOf(sections: PaperSectionSettings[], sectionId: string): PaperSectionSettings {
  const section = sections.find((s) => s.id === sectionId);
  if (!section) throw new Error(`unknown paper section: ${sectionId}`);
  return section;
}

/** 维持「整份数组按 `settings.sections` 顺序分组」这条不变式（`redistribute` 已经保证的同一顺序）：
 * 板块非空时紧跟在它最后一条之后；板块为空时插在下一个「有条目的后续板块」的第一条之前，
 * 都没有就放到数组末尾。`insertItems`（不带材料组的题）与 `moveToSection` 共用。 */
function sectionAppendIndex(items: DraftItem[], sections: PaperSectionSettings[], sectionId: string): number {
  let lastIndex = -1;
  for (let i = 0; i < items.length; i++) {
    if (items[i]!.sectionId === sectionId) lastIndex = i;
  }
  if (lastIndex !== -1) return lastIndex + 1;

  const rankOf = new Map(sections.map((section, index) => [section.id, index]));
  const myRank = rankOf.get(sectionId) ?? Number.POSITIVE_INFINITY;
  for (let i = 0; i < items.length; i++) {
    const rank = rankOf.get(items[i]!.sectionId) ?? Number.POSITIVE_INFINITY;
    if (rank > myRank) return i;
  }
  return items.length;
}

/** R7：新题插入到目标位置后，分值按 R4 用「它实际落位的板块内序号」取值——带材料且卷上已有
 * 同材料组时，插在组内按 `materialOrder` 排序的位置、板块跟组走；否则进 `sectionForType` 板块末尾
 * （忽略卷上已存在的题）。插入结果始终维持「整份数组按板块顺序分组」的不变式。 */
export function insertItems(
  items: DraftItem[],
  sections: PaperSectionSettings[],
  added: { questionId: string; meta: ItemMeta }[],
  metaOf: (id: string) => ItemMeta,
): DraftItem[] {
  let result = [...items];
  for (const { questionId, meta } of added) {
    if (result.some((item) => item.questionId === questionId)) continue;

    let sectionId: string;
    let insertAt: number;

    const groupEntries = meta.materialId
      ? result
          .map((item, index) => ({ item, index }))
          .filter(({ item }) => metaOf(item.questionId).materialId === meta.materialId)
      : [];

    if (groupEntries.length > 0) {
      sectionId = groupEntries[0]!.item.sectionId;
      const order = meta.materialOrder ?? Number.POSITIVE_INFINITY;
      insertAt = groupEntries[groupEntries.length - 1]!.index + 1;
      for (const entry of groupEntries) {
        const otherOrder = metaOf(entry.item.questionId).materialOrder ?? Number.POSITIVE_INFINITY;
        if (order < otherOrder) {
          insertAt = entry.index;
          break;
        }
      }
    } else {
      sectionId = sectionForType(sections, meta.type);
      insertAt = sectionAppendIndex(result, sections, sectionId);
    }

    // 分值按「它实际落位的板块内序号」——不是板块里已有条目的总数（那是插在末尾时的特例）。
    const indexInSection = result.slice(0, insertAt).filter((item) => item.sectionId === sectionId).length;
    const score = initialScore(sectionOf(sections, sectionId), indexInSection);
    result = [...result.slice(0, insertAt), { questionId, sectionId, score }, ...result.slice(insertAt)];
  }
  return result;
}

/** R7：以「单元」（单题或整个材料组）在板块内移动；到板块边界不动；返回新数组，不改原数组。 */
export function moveUnit(items: DraftItem[], questionId: string, delta: -1 | 1, metaOf: (id: string) => ItemMeta): DraftItem[] {
  const index = items.findIndex((item) => item.questionId === questionId);
  if (index === -1) return [...items];

  const [start, end] = unitRange(items, index, metaOf);
  const sectionId = items[start]!.sectionId;

  if (delta === -1) {
    if (start === 0 || items[start - 1]!.sectionId !== sectionId) return [...items];
    const [prevStart] = unitRange(items, start - 1, metaOf);
    const unit = items.slice(start, end);
    const prevUnit = items.slice(prevStart, start);
    return [...items.slice(0, prevStart), ...unit, ...prevUnit, ...items.slice(end)];
  }

  if (end >= items.length || items[end]!.sectionId !== sectionId) return [...items];
  const [, nextEnd] = unitRange(items, end, metaOf);
  const unit = items.slice(start, end);
  const nextUnit = items.slice(end, nextEnd);
  return [...items.slice(0, start), ...nextUnit, ...unit, ...items.slice(nextEnd)];
}

/** 整组（单题或材料组）搬到目标板块末尾，分值按目标板块 R4 重算。插入位置沿用
 * `sectionAppendIndex` 的规则，维持「整份数组按板块顺序分组」的不变式。 */
export function moveToSection(
  items: DraftItem[],
  sections: PaperSectionSettings[],
  questionId: string,
  sectionId: string,
  metaOf: (id: string) => ItemMeta,
): DraftItem[] {
  const index = items.findIndex((item) => item.questionId === questionId);
  if (index === -1) return [...items];

  const [start, end] = unitRange(items, index, metaOf);
  const group = items.slice(start, end);
  const rest = [...items.slice(0, start), ...items.slice(end)];
  const section = sectionOf(sections, sectionId);
  const insertAt = sectionAppendIndex(rest, sections, sectionId);
  const countBefore = rest.slice(0, insertAt).filter((item) => item.sectionId === sectionId).length;
  const movedGroup = group.map((item, offset) => ({
    ...item,
    sectionId,
    score: initialScore(section, countBefore + offset),
  }));
  return [...rest.slice(0, insertAt), ...movedGroup, ...rest.slice(insertAt)];
}

/** R21：按题型重新分配到 `sectionForType` 对应的板块；材料组跟组内第一题的题型走；分值按目标板块重算。 */
export function redistribute(items: DraftItem[], sections: PaperSectionSettings[], metaOf: (id: string) => ItemMeta): DraftItem[] {
  const bySection = new Map<string, DraftItem[]>();
  for (const section of sections) bySection.set(section.id, []);

  let i = 0;
  while (i < items.length) {
    const [start, end] = unitRange(items, i, metaOf);
    const unit = items.slice(start, end);
    const leaderType = metaOf(unit[0]!.questionId).type;
    const targetSectionId = sectionForType(sections, leaderType);
    const section = sectionOf(sections, targetSectionId);
    const bucket = bySection.get(targetSectionId)!;
    for (const item of unit) {
      const score = initialScore(section, bucket.length);
      bucket.push({ ...item, sectionId: targetSectionId, score });
    }
    i = end;
  }

  return sections.flatMap((section) => bySection.get(section.id) ?? []);
}

export function removeItem(items: DraftItem[], questionId: string): DraftItem[] {
  return items.filter((item) => item.questionId !== questionId);
}

/** 0.5 精度、无浮点误差：内部按「分 × 2 的整数」累加。 */
export function totalScore(items: DraftItem[]): number {
  const totalX2 = items.reduce((acc, item) => acc + Math.round(item.score * 2), 0);
  return totalX2 / 2;
}
