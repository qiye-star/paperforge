// 卷面渲染模型（docs/rebuild/12 §4.4，R5/R6/R7/R12/R13/R25）。
//
// `buildPaperSheetModel` 把「板块设置 + 条目 + 材料」压成 `PaperSheet`（Task 10）直接渲染的形状：
// 题号全卷连续、材料成组插入且不占题号、学生卷剥掉答案（R12 的第二道闸——服务端已经按 variant 剥过
// 一次，这里再剥一次，双保险）。

import type { QuestionType } from "../question-types";
import { formatQuestionNumber, sectionHeading, sectionScoreDetail } from "./paper-numbering";
import { effectiveStyle, presetByKey, type PaperPreset, type PaperSettings } from "./paper-presets";
import type { PaperStyle } from "./paper-style";

export type SheetVariant = "student" | "answers";

export type SheetAsset = {
  id: string;
  role: "question" | "option" | "answer";
  optionKey: string | null;
  label: string;
  url: string | null;
  width: number | null;
  height: number | null;
};

export type SheetItemInput = {
  questionId: string;
  sectionId: string;
  score: number;
  type: QuestionType;
  stem: string;
  options: { key: string; content: string }[];
  answer: string | null;
  analysis: string | null;
  materialId: string | null;
  assets: SheetAsset[];
};

export type SheetMaterialInput = {
  id: string;
  content: string | null;
  assets: Omit<SheetAsset, "role" | "optionKey">[];
};

export type SheetOptions =
  | { mode: "none" }
  | { mode: "text"; options: { key: string; content: string }[] }
  | { mode: "image"; columns: 2 | 4; aspect: number; cells: { key: string; asset: SheetAsset | null; caption: string }[] };

export type SheetQuestion = {
  questionId: string;
  number: number;
  numberLabel: string;
  score: number;
  type: QuestionType;
  stem: string;
  showFillBlank: boolean;
  stemAssets: SheetAsset[];
  options: SheetOptions;
  answerSpace: boolean;
  answer: { text: string; analysis: string; assets: SheetAsset[] } | null;
};

export type SheetBlock =
  | { kind: "material"; materialId: string; heading: string; content: string | null; assets: SheetMaterialInput["assets"] }
  | { kind: "question"; question: SheetQuestion };

export type SheetSection = { id: string; heading: string; detail: string; blocks: SheetBlock[] };

export type PaperSheetModel = {
  variant: SheetVariant;
  style: PaperStyle;
  compact: boolean;
  title: string;
  subtitle: string;
  notice: string;
  infoFields: string[];
  sections: SheetSection[];
  questionCount: number;
  totalScore: number;
};

/** 照搬 `lib/paper-templates.ts:284-286`：题干里已经有空位（下划线/省略号/半角括号夹两空格等）。 */
function questionStemHasAnswerBlank(stem: string): boolean {
  return /_{2,}|＿{2,}|—{3,}|\.{5,}|…{2,}|\\(?:underline|blank)\s*(?:\{|\b)|[（(]\s{2,}[）)]/.test(stem);
}

/** 能排进 A..最大字母网格的选项键：大写化之后恰好一个 A–Z 字母。 */
const LETTER_OPTION_KEY = /^[A-Z]$/;

/**
 * R13：选项图排版。有任一 `role = option` 且带 `optionKey` 的图 → 图片模式，否则文字模式（无选项 → none）。
 *
 * 图片模式先铺「A..出现过的最大字母」的网格（字母键大写化后只认 `^[A-Z]$`，所以网格最多 26 格），缺图的字母留空格。
 * 非字母键（空串、"1"、"①"、"(3)"……）不参与网格计算（M-1：以前按 `charCodeAt` 算区间，空串得 NaN → 零格、图全丢；
 * 低于 "A" 的键零格；"①" 会铺出九千多格），而是**按原顺序追加成额外格、标签就是原样的键**：
 *
 * 1. 没进网格的选项图（非字母键 / 没有键 / 同一字母的第二张图），按 `assets` 里的顺序——一张图都不丢；
 *    非字母键的图带上同键文字选项的内容作 caption；
 * 2. 再是既不是字母键、也没有同键图片的文字选项（asset 为空、caption 是文字）——文字也不丢。
 *
 * 所以格数上界是 26 + 选项图数 + 选项数。
 */
export function buildOptionGrid(
  options: SheetItemInput["options"],
  assets: SheetAsset[],
  columns: PaperStyle["optionColumns"],
): SheetOptions {
  const allOptionImages = assets.filter((asset) => asset.role === "option");
  if (!allOptionImages.some((asset) => asset.optionKey)) {
    return options.length === 0 ? { mode: "none" } : { mode: "text", options };
  }

  const normalizeKey = (key: string | null) => (key ?? "").toLocaleUpperCase();
  const isLetter = (key: string) => LETTER_OPTION_KEY.test(key);

  const captionByKey = new Map<string, string>();
  for (const option of options) {
    const key = normalizeKey(option.key);
    if (!captionByKey.has(key)) captionByKey.set(key, option.content);
  }

  const gridImageByKey = new Map<string, SheetAsset>();
  const extraImages: SheetAsset[] = [];
  for (const image of allOptionImages) {
    const key = normalizeKey(image.optionKey);
    if (isLetter(key) && !gridImageByKey.has(key)) gridImageByKey.set(key, image);
    else extraImages.push(image);
  }

  let maxCode = -1;
  for (const key of [...options.map((option) => normalizeKey(option.key)), ...gridImageByKey.keys()]) {
    if (isLetter(key)) maxCode = Math.max(maxCode, key.charCodeAt(0));
  }

  const cells: { key: string; asset: SheetAsset | null; caption: string }[] = [];
  for (let code = "A".charCodeAt(0); code <= maxCode; code++) {
    const key = String.fromCharCode(code);
    cells.push({ key, asset: gridImageByKey.get(key) ?? null, caption: captionByKey.get(key) ?? "" });
  }

  const captionedKeys = new Set<string>();
  for (const image of extraImages) {
    const key = normalizeKey(image.optionKey);
    // 同一字母的第二张图：caption 已经在网格那格上了，这里不重复。
    const caption = !isLetter(key) && !captionedKeys.has(key) ? captionByKey.get(key) ?? "" : "";
    if (!isLetter(key)) captionedKeys.add(key);
    cells.push({ key: image.optionKey ?? "", asset: image, caption });
  }
  const seenTextKeys = new Set<string>();
  for (const option of options) {
    const key = normalizeKey(option.key);
    if (isLetter(key) || captionedKeys.has(key) || seenTextKeys.has(key)) continue;
    seenTextKeys.add(key);
    cells.push({ key: option.key, asset: null, caption: option.content });
  }

  const dimensionedRatios = allOptionImages
    .filter((image) => image.width && image.height)
    .map((image) => image.height! / image.width!);
  const aspect = dimensionedRatios.length > 0 ? Math.max(...dimensionedRatios) : 0.75;

  const gridColumns: 2 | 4 = columns === 4 ? 4 : 2;
  return { mode: "image", columns: gridColumns, aspect, cells };
}

function materialHeading(startNumber: number, endNumber: number): string {
  return startNumber === endNumber ? `阅读材料（第 ${startNumber} 题）` : `阅读材料（第 ${startNumber}～${endNumber} 题）`;
}

export function buildPaperSheetModel(input: {
  title: string;
  subtitle: string;
  settings: PaperSettings;
  items: SheetItemInput[];
  materials: SheetMaterialInput[];
  variant: SheetVariant;
  /** 按试卷记录的版本解析出来的预设（`resolvePreset`）；缺省 = 内置 v1（阶段 14 D3）。 */
  preset?: PaperPreset;
}): PaperSheetModel {
  const { title, subtitle, settings, items, materials, variant } = input;
  const preset = input.preset ?? presetByKey(settings.presetKey);
  const style = effectiveStyle(settings, preset);
  const infoFields = settings.showCandidateInfo ? preset.infoFields : [];
  const materialById = new Map(materials.map((material) => [material.id, material]));

  const knownSectionIds = new Set(settings.sections.map((section) => section.id));
  const fallbackSectionId = settings.sections[0]?.id;
  const bucket = new Map<string, SheetItemInput[]>();
  for (const section of settings.sections) bucket.set(section.id, []);
  for (const item of items) {
    const sectionId = knownSectionIds.has(item.sectionId) ? item.sectionId : fallbackSectionId;
    if (sectionId === undefined) continue;
    bucket.get(sectionId)!.push(item);
  }

  let globalNumber = 0;
  let questionCount = 0;
  let totalScoreX2 = 0;
  let sectionOrdinal = 0;
  const sections: SheetSection[] = [];

  for (const section of settings.sections) {
    const sectionItems = bucket.get(section.id) ?? [];
    if (sectionItems.length === 0) continue;

    const blocks: SheetBlock[] = [];
    const scores: number[] = [];
    let lastMaterialId: string | null = null;
    let i = 0;
    while (i < sectionItems.length) {
      const item = sectionItems[i]!;
      if (item.materialId && item.materialId !== lastMaterialId) {
        let groupEnd = i;
        while (groupEnd < sectionItems.length && sectionItems[groupEnd]!.materialId === item.materialId) groupEnd++;
        const startNumber = globalNumber + 1;
        const endNumber = globalNumber + (groupEnd - i);
        const material = materialById.get(item.materialId);
        blocks.push({
          kind: "material",
          materialId: item.materialId,
          heading: materialHeading(startNumber, endNumber),
          content: variant === "student" ? material?.content ?? null : null,
          assets: variant === "student" ? material?.assets ?? [] : [],
        });
      }
      lastMaterialId = item.materialId;

      globalNumber += 1;
      questionCount += 1;
      const number = globalNumber;
      totalScoreX2 += Math.round(item.score * 2);
      scores.push(item.score);

      const stemAssets = item.assets.filter((asset) => asset.role === "question");
      const options = buildOptionGrid(item.options, item.assets, style.optionColumns);
      const showFillBlank = item.type === "fill" && !questionStemHasAnswerBlank(item.stem);
      const answerSpace = item.type === "answer";
      const answer =
        variant === "answers"
          ? {
              text: item.answer || "未录入",
              analysis: item.analysis || "未录入",
              assets: item.assets.filter((asset) => asset.role === "answer"),
            }
          : null;

      blocks.push({
        kind: "question",
        question: {
          questionId: item.questionId,
          number,
          numberLabel: formatQuestionNumber(number, style.questionNumberStyle),
          score: item.score,
          type: item.type,
          stem: item.stem,
          showFillBlank,
          stemAssets,
          options,
          answerSpace,
          answer,
        },
      });
      i += 1;
    }

    sections.push({
      id: section.id,
      heading: sectionHeading(sectionOrdinal, section.title),
      detail: sectionScoreDetail(scores),
      blocks,
    });
    sectionOrdinal += 1;
  }

  return {
    variant,
    style,
    compact: preset.compact,
    title,
    subtitle,
    notice: settings.notice,
    infoFields,
    sections,
    questionCount,
    totalScore: totalScoreX2 / 2,
  };
}
