/**
 * 组卷工作台（Task 12，J-Builder）的纯计算：新卷初始草稿（R19）、保存状态文案（D3）、智能补齐结果提示（R16）、
 * 预览分页参考线（R14：屏幕预览是一整张纸，按「页高 − 上下边距」画虚线）与「这个单元能不能上移 / 下移」（R7）。
 * 零 IO、零 React，页面与子组件共用。
 */
import {
  formatScore,
  moveUnit,
  newPaperSettingsFor,
  stageLabel,
  type DraftItem,
  type EducationStage,
  type FetchedPreset,
} from "@jianti/domain";

import type { BankQuestion } from "@jianti/api-client";

import { metaLookup, type PaperDraft, type SaveStatus } from "./paperReducer";

/**
 * R19：新卷的学科 / 学段取当前教学范围，标题 `{学段}{学科}练习卷`、副标题 `建议用时 90 分钟`。
 * `presets`（阶段 14 D3）是已拉回来的预设版本：新卷用默认预设键的最新已发布版本；没有 = 内置 v1。
 */
export function newPaperDraft(
  subject: string,
  stage: EducationStage,
  presets?: readonly FetchedPreset[],
): PaperDraft {
  return {
    presets,
    paperId: null,
    folderId: null,
    title: `${stageLabel(stage)}${subject}练习卷`,
    subtitle: "建议用时 90 分钟",
    settings: newPaperSettingsFor(subject, stage, undefined, presets),
    items: [],
    questions: {},
    selectedQuestionId: null,
  };
}

const STATUS_LABELS: Readonly<Record<SaveStatus, string>> = {
  idle: "尚未选择题目",
  dirty: "有未保存修改",
  saving: "正在保存…",
  saved: "已保存",
  error: "保存失败",
};

export function saveStatusLabel(status: SaveStatus): string {
  return STATUS_LABELS[status];
}

/** 智能补齐的三种结果提示。 */
export function smartFillMessage(result: { added: number; shortfall: number; targetTotal: number }): string {
  const shortfall = formatScore(result.shortfall);
  if (result.added === 0) return `当前范围内没有可补的题，还差 ${shortfall} 分`;
  if (result.shortfall <= 0) return `已补 ${result.added} 题，总分 ${formatScore(result.targetTotal)} 分`;
  return `已补 ${result.added} 题，还差 ${shortfall} 分：当前范围内没有更多合适的题`;
}

/** 分值规则（全局约束）：0 ≤ score ≤ 100，步长 0.5；NaN / Infinity 一律拒绝。 */
export function isValidScore(value: number): boolean {
  if (!Number.isFinite(value) || value < 0 || value > 100) return false;
  const doubled = value * 2;
  return Math.abs(doubled - Math.round(doubled)) < 1e-9;
}

/** 空串 / 非数字 → null。 */
export function parseScore(text: string): number | null {
  if (text.trim() === "") return null;
  const value = Number(text);
  return isValidScore(value) ? value : null;
}

/** CSS 像素 / 毫米（96 dpi）。 */
export const PX_PER_MM = 96 / 25.4;

export type PageGuide = { page: number; top: number };

/**
 * 按卷面高度（CSS 像素，未缩放）算页数与第 2 页起的分页参考线位置。打印时 `@page` 留边、每页可排
 * 「页高 − 上下边距」的内容；屏幕上是一整张带上下 padding 的纸，所以第 k 页从 `上边距 + (k-1) × 内容高` 开始。
 */
export function pageGuides(
  sheetHeightPx: number,
  page: { pageHeightMm: number; marginTopMm: number; marginBottomMm: number },
): { pages: number; guides: PageGuide[] } {
  const marginTop = page.marginTopMm * PX_PER_MM;
  const contentHeight = (page.pageHeightMm - page.marginTopMm - page.marginBottomMm) * PX_PER_MM;
  if (!(sheetHeightPx > 0) || !(contentHeight > 0)) return { pages: 1, guides: [] };
  const content = sheetHeightPx - marginTop - page.marginBottomMm * PX_PER_MM;
  // 1px 的容差：`min-height` 恰好一页时，测量值的小数误差不该多算出一页。
  const pages = Math.max(1, Math.ceil((content - 1) / contentHeight));
  const guides: PageGuide[] = [];
  for (let k = 2; k <= pages; k += 1) guides.push({ page: k, top: marginTop + (k - 1) * contentHeight });
  return { pages, guides };
}

/** R7：以单元（一道题或一整组材料题）在板块内移动；到板块边界 `moveUnit` 原样返回——据此禁用按钮。 */
export function canMoveItem(
  items: DraftItem[],
  questions: Record<string, BankQuestion>,
  questionId: string,
  delta: -1 | 1,
): boolean {
  if (!items.every((item) => questions[item.questionId])) return false;
  const moved = moveUnit(items, questionId, delta, metaLookup(questions));
  return moved.some((item, index) => item.questionId !== items[index]?.questionId);
}

/**
 * 新卷「有没有动过」：有题、改了标题/副标题、或设置不等于「当前预设下的全新设置」都算。
 * 设置的基线随预设拉取结果变化（`setPresets` 会就地换成最新版），所以不能只比初始指纹。
 */
export function isNewDraftEdited(draft: PaperDraft, initial: PaperDraft): boolean {
  if (draft.items.length > 0) return true;
  if (draft.title !== initial.title || draft.subtitle !== initial.subtitle) return true;
  const baseline = newPaperSettingsFor(initial.settings.subject, initial.settings.stage, undefined, draft.presets);
  return JSON.stringify(draft.settings) !== JSON.stringify(baseline);
}
