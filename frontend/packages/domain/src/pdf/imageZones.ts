/**
 * 图片分区——docs/rebuild/10e §一（决策 31/32）。10d 的归属规则是「图片归起点不晚于它的最后一个主人」
 * （`associateImages.ts::associateImagesToOwners`），只看题号锚点，分不出图片落在题面区、答案区，还是答案区
 * 结束之后的空档：2021答案 第 12 页那张文言短文图排在第 10 题解析最后一行「选D」之后、第 11 题题号之前，
 * 被当成第 10 题的题图，它其实是第 11~12 题共用的材料；答案区里的解析配图也被当成题图，组卷时会印进学生卷。
 *
 * 这里对每张图，用它的**垂直中心** `cy = y + height / 2` 与**原始文字行**的行顶 / 行底比较
 * （`parseQuestions.ts::QuestionLineLayout`，**不用**延伸过、并过图的题框——那会拿图自己去证明图属于谁）。
 * 先找「主人」：起点不晚于 `cy` 的最后一个块（题目 / 材料 / 节标记，按页码、再按 y 比较，与 10d 的归属顺序
 * 一致）。主人是题目 Q 时再分四类：
 *
 * | 区域 | 判定 | 归属 |
 * |---|---|---|
 * | `inline` | `cy` 落在 Q 的题号行行顶 ~ 行底之内（题干里的行内小图，如 2020答案 第 15 题的音符） | Q，题图 |
 * | `question` | 其余落在 Q 答案区之前的（没有答案区时：Q 最后一行文字的行底之前，或见下「纯试卷」） | Q，题图 |
 * | `answer` | Q 的答案区起点之后、Q 最后一行文字的行底之前 | Q，答案图 |
 * | `gap` | Q 最后一行文字的行底之后、下一题起点之前，见下 | 不归任何题 |
 *
 * 答案区起点与 10d 的 `spans` 同一个（题块里第一处答案标签，没有时退到解析标签）。`answer` 即规格说的「图下方
 * 到下一题之间还有 Q 的解析」；图的中心压在最后一行解析上（解析行里的小图，2022答案 数学第 13 题）也算 `answer`
 * ——`gap` 的口径是「最后一行的行底之后」，两者之间不留空子。
 *
 * 空档（`gap`）三种来源（`LooseImageReason`）：
 * - `after_answer`：Q 有答案区（答案卷）——最后一行之后的图一律不自动绑；
 * - `cued_next_stem`：Q 没有答案区（纯试卷）——只有下一题题干带引用提示词（`REFERENCE_CUE_WORDS`）时才算空档，
 *   否则照旧归 Q（纯试卷里题目下方的图多数是这道题自己的配图）；
 * - `section_leading`：主人是题目节的节标记——本节第一个题号之前、又不在任何共用材料范围里的图。
 *
 * 落在 10d 共用材料范围里（材料起点之后、下一个块起点之前）的图仍归材料；落在非题目节（考情汇总之类）里、
 * 或全卷第一个块之前的图不归任何人（与 10d 一样丢弃）。规格表里「cy 落在 Q 下方第一道题的题号行」那半句
 * 不需要单独判：下一题的起点不晚于它自己的题号行行顶，`cy` 落进那一行时下一题本身就是 Q。
 *
 * 建议（决策 32）：下一题题干带引用提示词时 `suggested = "after"`，否则 `null`——建议不等于绑定。
 */

import type { PagePosition, PositionedImage } from "./associateImages.ts";
import type { LineBand, QuestionLineLayout } from "./parseQuestions.ts";

export type ImageZone = "inline" | "question" | "answer" | "gap";
/** 归本题的三类（`gap` 不归任何题）。 */
export type OwnedImageZone = Exclude<ImageZone, "gap">;
export type LooseImageReason = "after_answer" | "cued_next_stem" | "section_leading";
export type LooseImageSuggestion = "after" | null;

/** 下一题题干里的引用提示词（10e §1.2，不区分大小写）。 */
export const REFERENCE_CUE_WORDS: readonly string[] = [
  "文段",
  "文中",
  "短文",
  "材料",
  "阅读",
  "漫画",
  "如图",
  "下图",
  "图中",
  "下列说法",
  "以下说法",
  "横线",
  "这段",
  "这一段",
  "picture",
  "passage",
  "according to",
];

/** 比较前去掉全部空白再转小写——文字层里英文词间的空格数不可靠，中文字之间偶尔也会插进空格。 */
function normalizeForCue(text: string): string {
  return text.replace(/\s+/g, "").toLowerCase();
}

const NORMALIZED_CUE_WORDS = REFERENCE_CUE_WORDS.map(normalizeForCue);

/** 题干里有没有引用提示词（`REFERENCE_CUE_WORDS`，不区分大小写、忽略空白）。 */
export function hasReferenceCue(stem: string): boolean {
  const normalized = normalizeForCue(stem);
  return NORMALIZED_CUE_WORDS.some((word) => normalized.includes(word));
}

/** 归本题的图上送时的 `roleHint`：只有答案区的图是 `"answer"`，其余（题图）为 `null`。 */
export function roleHintOf(zone: OwnedImageZone): "answer" | null {
  return zone === "answer" ? "answer" : null;
}

/**
 * 参与分区的一个块。`question` 的起点是它第一行（有前导行时是前导行，否则是题号行）的行顶；`material`/`section`
 * 的起点由调用方给（材料取它第一个框的上沿，节标记取本节第一行的行顶），`null` 表示没有位置、不参与。
 */
export type ZoneBlock =
  | { kind: "question"; layout: QuestionLineLayout; stem: string }
  | { kind: "material"; start: PagePosition | null }
  | { kind: "section"; start: PagePosition | null; isQuestionSection: boolean };

/** 一张图的分区结果。`block`/`before`/`after` 都是 `blocks` 里的下标（`before`/`after` 恒指向题目块）。 */
export type ImagePlacement =
  | { kind: "question"; block: number; zone: OwnedImageZone }
  | { kind: "material"; block: number }
  | {
      kind: "loose";
      /** 空档上方那道题（节首时为 `null`）。 */
      before: number | null;
      /** 空档下方那道题（卷末时为 `null`）。 */
      after: number | null;
      reason: LooseImageReason;
      suggested: LooseImageSuggestion;
    }
  | { kind: "none" };

/** 阅读顺序上的先后：先比页码，同页再比 y（百分比，从页面顶部往下量）。 */
function comparePosition(a: PagePosition, b: PagePosition): number {
  return a.pageNumber !== b.pageNumber ? a.pageNumber - b.pageNumber : a.y - b.y;
}

function blockStart(block: ZoneBlock): PagePosition | null {
  if (block.kind !== "question") return block.start;
  const first = block.layout.lines[0];
  return first ? { pageNumber: first.band.pageNumber, y: first.band.top } : null;
}

function inBand(position: PagePosition, band: LineBand): boolean {
  return position.pageNumber === band.pageNumber && position.y >= band.top && position.y <= band.bottom;
}

/** 严格在这一行的行底之后（同页比 y，跨页比页码）。 */
function isBelow(position: PagePosition, band: LineBand): boolean {
  return position.pageNumber !== band.pageNumber ? position.pageNumber > band.pageNumber : position.y > band.bottom;
}

type QuestionBlock = Extract<ZoneBlock, { kind: "question" }>;

function classifyInQuestion(
  center: PagePosition,
  owner: number,
  question: QuestionBlock,
  next: { index: number; block: QuestionBlock } | null,
): ImagePlacement {
  const { anchor, lines } = question.layout;
  if (anchor && inBand(center, anchor)) return { kind: "question", block: owner, zone: "inline" };
  const last = lines.at(-1);
  const answerStart = lines.find((line) => line.part === "answer")?.band ?? null;
  if (last && !isBelow(center, last.band)) {
    const inAnswer =
      answerStart !== null && comparePosition({ pageNumber: answerStart.pageNumber, y: answerStart.top }, center) <= 0;
    return { kind: "question", block: owner, zone: inAnswer ? "answer" : "question" };
  }
  const cued = next !== null && hasReferenceCue(next.block.stem);
  const after = next?.index ?? null;
  if (answerStart) {
    return { kind: "loose", before: owner, after, reason: "after_answer", suggested: cued ? "after" : null };
  }
  if (cued) return { kind: "loose", before: owner, after, reason: "cued_next_stem", suggested: "after" };
  return { kind: "question", block: owner, zone: "question" };
}

/**
 * 按模块说明给每张图分区，返回与 `images` 一一对应的结果。`blocks` 内部按起点排序（跨页单调）；起点相同的
 * 块保持传入顺序、排在后面的优先当主人——节标记要排在与它同起点的题目之前（结构推断出的节就从第一个题号
 * 开始）。
 */
export function classifyImageZones(
  images: readonly PositionedImage[],
  blocks: readonly ZoneBlock[],
): ImagePlacement[] {
  const ordered: { index: number; start: PagePosition }[] = [];
  blocks.forEach((block, index) => {
    const start = blockStart(block);
    if (start) ordered.push({ index, start });
  });
  ordered.sort((a, b) => comparePosition(a.start, b.start)); // Array.prototype.sort 是稳定排序

  /** 排序后第 `from` 个之后的第一道题。 */
  const nextQuestionAfter = (from: number): { index: number; block: QuestionBlock } | null => {
    for (let k = from + 1; k < ordered.length; k++) {
      const entry = ordered[k];
      const block = entry ? blocks[entry.index] : undefined;
      if (entry && block?.kind === "question") return { index: entry.index, block };
    }
    return null;
  };

  return images.map((image): ImagePlacement => {
    const center: PagePosition = { pageNumber: image.pageNumber, y: image.box.y + image.box.height / 2 };
    let position = -1;
    for (let k = 0; k < ordered.length; k++) {
      const entry = ordered[k];
      if (entry && comparePosition(entry.start, center) <= 0) position = k;
      else break;
    }
    const entry = ordered[position];
    const block = entry ? blocks[entry.index] : undefined;
    if (!entry || !block) return { kind: "none" };
    switch (block.kind) {
      case "material":
        return { kind: "material", block: entry.index };
      case "section": {
        if (!block.isQuestionSection) return { kind: "none" };
        const next = nextQuestionAfter(position);
        const cued = next !== null && hasReferenceCue(next.block.stem);
        return {
          kind: "loose",
          before: null,
          after: next?.index ?? null,
          reason: "section_leading",
          suggested: cued ? "after" : null,
        };
      }
      case "question":
        return classifyInQuestion(center, entry.index, block, nextQuestionAfter(position));
    }
  });
}
