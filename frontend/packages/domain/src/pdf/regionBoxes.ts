/**
 * 题目 / 材料框的几何——docs/rebuild/10d §1.1。三步，按调用顺序：
 *
 * 1. `boxForLines`：一组文字行（同一题、同一页、同一段）→ 框。y 取首行行顶 ~ 末行行底，x 取各行最小 ~
 *    最大，四周各留 `SPAN_Y_PADDING`/`SPAN_X_PADDING` 后钳到页面（x 钳到所在栏）。
 * 2. `extendToNextBlocks`：题面段 / 材料段的下沿延伸到**同页下一个块**（本题答案区、下一题、下一则材料）
 *    的行顶之前 `NEXT_BLOCK_GAP` 处——图片选项排在题干文字下方、文字层里没有它们，只按文字行算框会漏图
 *    （2023答案 24 张已归属图片里 17 张在框外）。只看文字，`parseQuestionsDetailed` 里就做。
 * 3. `fitSpansToImages`：本页最后一块没有「下一个块」可延伸，改为并上**本题已归属的图片**
 *    （10e 起由 `imageZones.ts` 分区，调用方只传题号行 / 题面区的图：答案图与空档图 `looseImages` 都不传）；
 *    x 范围同样并上这些图片；某页只有图片、没有题面文字（图片选项整页跨过去）时，用这些图片单独生成这一页的
 *    题面框。只处理题面区（答案区之前）的图片——答案区里的是解析配图或版面广告，不进题面框。
 * 4. `retreatAboveImages`（10e）：第 2 步只看文字，没有答案区的题（纯试卷）题面段是本题最后一块，会一路延伸到
 *    下一题之前，把两题之间待绑定的图也盖进去——把下沿收回到这类图的上沿之前。
 *
 * 延伸 / 并图都不越过同页的下一个块（留 `NEXT_BLOCK_GAP`），也不越过同页的上一个块，所以相邻两题的框
 * 只会在各自 0.6 的留白里互相咬进去一点（≤ 0.2），不会真的叠在一起。
 */

import type { PercentBox } from "./extractImages.ts";
import type { LineSpan, QuestionPart, QuestionPartSpan } from "./parseQuestions.ts";

/** 四周留白（百分比单位）：上下各 0.6，左右各 0.8。 */
export const SPAN_Y_PADDING = 0.6;
export const SPAN_X_PADDING = 0.8;
/** 延伸到下一个块时，离下一个块的行顶留出的空隙。 */
export const NEXT_BLOCK_GAP = 0.4;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 框坐标保留 3 位小数（0.001% 远小于任何可见误差）——只是为了让上送的 JSON 别带着十几位的浮点尾巴。 */
export function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function toBox(x0: number, y0: number, x1: number, y1: number): PercentBox {
  const left = round3(x0);
  const top = round3(y0);
  return { x: left, y: top, width: round3(Math.max(0, x1 - left)), height: round3(Math.max(0, y1 - top)) };
}

/**
 * 一组行 → 一个框（见模块说明第 1 步）。所在栏由这组行自己的 `columnXStart`/`columnXEnd` 决定（单栏页
 * 恒为 0/100）。极端情形——同一段在同一页上跨了两栏——合同要求每个 (页, 段) 只有一个框，只能取两栏的
 * 并集，不丢内容；五份真卷全是单栏，实际没有触发过。
 */
export function boxForLines(spans: readonly LineSpan[]): PercentBox {
  let top = Infinity;
  let bottom = -Infinity;
  let left = Infinity;
  let right = -Infinity;
  let columnLeft = Infinity;
  let columnRight = -Infinity;
  for (const span of spans) {
    top = Math.min(top, span.yTop ?? span.y);
    bottom = Math.max(bottom, span.yBottom ?? span.y);
    left = Math.min(left, span.xStart);
    right = Math.max(right, span.xEnd);
    columnLeft = Math.min(columnLeft, span.columnXStart ?? 0);
    columnRight = Math.max(columnRight, span.columnXEnd ?? 100);
  }
  columnLeft = clamp(columnLeft, 0, 100);
  columnRight = clamp(columnRight, columnLeft, 100);
  const y0 = clamp(top - SPAN_Y_PADDING, 0, 100);
  const y1 = clamp(bottom + SPAN_Y_PADDING, y0, 100);
  const x0 = clamp(left - SPAN_X_PADDING, columnLeft, columnRight);
  const x1 = clamp(right + SPAN_X_PADDING, x0, columnRight);
  return toBox(x0, y0, x1, y1);
}

/** 框里文字的行顶——框是「行顶 - 留白」钳过的结果，反推回去（钳到 0 时就是 0）。 */
function textTopOf(box: PercentBox): number {
  return box.y > 0 ? box.y + SPAN_Y_PADDING : 0;
}

/** 参与「同页下一个块」判断的一段：`extend` 为真的段（题面、材料）才会被延伸。 */
export interface BlockPart {
  pageNumber: number;
  bbox: PercentBox;
  /** 这一段文字的行顶（`extendToNextBlocks` 用下一个块的这个值当延伸终点）。 */
  textTop: number;
  extend: boolean;
}

/**
 * 模块说明第 2 步。`parts` 必须按阅读顺序排列（跨页单调）。第 i 段的「同页下一个块」就是第 i+1 段
 * ——前提是它在同一页；不在同一页说明第 i 段是本页最后一块，不延伸（留给 `fitSpansToImages`）。
 * 下一个块的行顶比本段现有下沿还高（两栏页右栏回到页顶）时不延伸。原地改写 `bbox`。
 */
export function extendToNextBlocks(parts: readonly BlockPart[]): void {
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const next = parts[i + 1];
    if (!part || !part.extend || !next || next.pageNumber !== part.pageNumber) continue;
    const bottom = part.bbox.y + part.bbox.height;
    const target = clamp(next.textTop - NEXT_BLOCK_GAP, 0, 100);
    if (target > bottom) part.bbox = toBox(part.bbox.x, part.bbox.y, part.bbox.x + part.bbox.width, target);
  }
}

/** `fitSpansToImages` 的一个框主人（一道题或一则材料）：它的框（阅读顺序）与归属给它的图片。 */
export interface SpanOwner {
  spans: readonly QuestionPartSpan[];
  images: readonly { pageNumber: number; box: PercentBox }[];
}

interface Slot {
  owner: number;
  pageNumber: number;
  part: QuestionPart;
  /** 并图之前的框——下沿 / 上沿再怎么收，也不能缩进原来的文字框。 */
  base: PercentBox | null;
  bbox: PercentBox;
  textTop: number;
}

function partRank(part: QuestionPart): number {
  return part === "question" ? 0 : 1;
}

/**
 * 模块说明第 3 步。`owners` 按阅读顺序排列（题目与材料交错），返回与之一一对应的新框列表（每个主人
 * 内部仍是「题面各页 → 答案区各页」）。
 *
 * 图片属于题面区还是答案区：图片顶边不早于本题第一个答案区框的行顶（同页比 y，跨页比页码）就算答案区，
 * 不并；材料没有答案区。题面区的图片并进同页的题面框（没有就新建一个），然后逐页按阅读顺序把每个框的
 * 下沿钳到「下一个框的行顶 - `NEXT_BLOCK_GAP`」、上沿钳到「上一个框的下沿 + `NEXT_BLOCK_GAP`」，但都不缩进
 * 原来的文字框。
 */
export function fitSpansToImages(owners: readonly SpanOwner[]): QuestionPartSpan[][] {
  const perOwner: Slot[][] = owners.map((owner, index) =>
    owner.spans.map((span) => ({
      owner: index,
      pageNumber: span.pageNumber,
      part: span.part,
      base: span.bbox,
      bbox: span.bbox,
      textTop: textTopOf(span.bbox),
    })),
  );

  owners.forEach((owner, index) => {
    const slots = perOwner[index];
    if (!slots) return;
    const firstAnswer = slots.find((slot) => slot.part === "answer");
    for (const image of owner.images) {
      if (firstAnswer) {
        const afterAnswer =
          image.pageNumber > firstAnswer.pageNumber ||
          (image.pageNumber === firstAnswer.pageNumber && image.box.y >= firstAnswer.textTop);
        if (afterAnswer) continue;
      }
      const x0 = clamp(image.box.x - SPAN_X_PADDING, 0, 100);
      const y0 = clamp(image.box.y - SPAN_Y_PADDING, 0, 100);
      const x1 = clamp(image.box.x + image.box.width + SPAN_X_PADDING, x0, 100);
      const y1 = clamp(image.box.y + image.box.height + SPAN_Y_PADDING, y0, 100);
      const slot = slots.find((s) => s.part === "question" && s.pageNumber === image.pageNumber);
      if (slot) {
        const b = slot.bbox;
        slot.bbox = toBox(
          Math.min(b.x, x0),
          Math.min(b.y, y0),
          Math.max(b.x + b.width, x1),
          Math.max(b.y + b.height, y1),
        );
      } else {
        slots.push({
          owner: index,
          pageNumber: image.pageNumber,
          part: "question",
          base: null,
          bbox: toBox(x0, y0, x1, y1),
          textTop: image.box.y,
        });
      }
    }
    slots.sort((a, b) => partRank(a.part) - partRank(b.part) || a.pageNumber - b.pageNumber);
  });

  // 逐页按阅读顺序（主人顺序 → 主人内部顺序）钳上下沿，保证相邻框不叠。
  const byPage = new Map<number, Slot[]>();
  for (const slots of perOwner) {
    for (const slot of slots) {
      const list = byPage.get(slot.pageNumber);
      if (list) list.push(slot);
      else byPage.set(slot.pageNumber, [slot]);
    }
  }
  for (const list of byPage.values()) {
    for (let i = 0; i < list.length; i++) {
      const slot = list[i];
      if (!slot) continue;
      const prev = list[i - 1];
      const next = list[i + 1];
      const b = slot.bbox;
      let top = b.y;
      let bottom = b.y + b.height;
      if (next && next.textTop > slot.textTop) {
        bottom = Math.min(bottom, next.textTop - NEXT_BLOCK_GAP);
      }
      if (prev) {
        const prevBottom = prev.bbox.y + prev.bbox.height;
        if (prevBottom < bottom) top = Math.max(top, prevBottom + NEXT_BLOCK_GAP);
      }
      if (slot.base) {
        top = Math.min(top, slot.base.y);
        bottom = Math.max(bottom, slot.base.y + slot.base.height);
      }
      if (bottom > top) slot.bbox = toBox(b.x, top, b.x + b.width, bottom);
    }
  }

  return perOwner.map((slots) =>
    slots.map((slot) => ({ pageNumber: slot.pageNumber, part: slot.part, bbox: slot.bbox })),
  );
}

/**
 * 模块说明第 4 步（10e）：题面框不盖住空档里的图（`imageZones.ts` 判成 `gap`、进 `looseImages` 的图）。
 * 第 2 步的同页延伸只看文字：没有答案区的题（纯试卷）题面段是本题最后一块，会一路延伸到下一题之前，把两题之间
 * 待绑定的短文图也盖进去（5 份试卷的 8 张空档图原先全在上一题的题面框里）。这里把盖住某张图上沿的题面框下沿
 * 收回到图片上沿之前 `NEXT_BLOCK_GAP` 处，但不缩进 `keepBottom(页码)`——这一页上本题必须盖住的最低处
 * （题面区文字行与题图的下沿，调用方已加上留白）。只收不放；图的上沿不在框里（图压着本题首行、或整张在框下面）
 * 以及 x 方向不相交时不动。答案区的框不延伸，不用收。
 */
export function retreatAboveImages(
  spans: readonly QuestionPartSpan[],
  keepBottom: (pageNumber: number) => number,
  images: readonly { pageNumber: number; box: PercentBox }[],
): QuestionPartSpan[] {
  return spans.map((span) => {
    if (span.part !== "question") return span;
    const b = span.bbox;
    const originalBottom = b.y + b.height;
    const floor = Math.max(b.y, keepBottom(span.pageNumber));
    let bottom = originalBottom;
    for (const image of images) {
      if (image.pageNumber !== span.pageNumber) continue;
      const xOverlap = Math.min(b.x + b.width, image.box.x + image.box.width) - Math.max(b.x, image.box.x);
      if (xOverlap <= 0 || image.box.y <= b.y || image.box.y >= bottom) continue;
      bottom = Math.max(floor, Math.min(bottom, image.box.y - NEXT_BLOCK_GAP));
    }
    return bottom < originalBottom ? { ...span, bbox: toBox(b.x, b.y, b.x + b.width, bottom) } : span;
  });
}
