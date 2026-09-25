/**
 * 图片按坐标归属到题目——08b 文档 §4.5：图片的 (页码, y) 落在哪两个题号锚点之间就归
 * 哪道题；跨页时归属"开始的那道题"（即：某道题的跨度从它自己的题号锚点开始，一路
 * 延伸到下一道题的题号锚点为止，图片落在这个区间内就是这道题的）。
 *
 * 这是"图片→题目"归属推断从零到有的第一版实现——`run-path-a.ts` 之前一直硬编码
 * `images: []`（已知限制，见该脚本注释），因为 `extractImages.ts` 精确算出的图片坐标
 * 一直没有下游可用；`parseQuestions.ts` 新增的 `span` 字段（08b 第二阶段）补上了这个
 * 缺口。
 *
 * 只依赖题目的 `span`（页码 + 百分比坐标，见 `parseQuestions.ts::QuestionSpan`）与
 * 图片自己的 `pageNumber`/`box`（同一套百分比坐标系，见 `coords.ts`）——不关心图片
 * 是否已经被 `groupOptions.ts` 归成一组图片选项，`ExtractedImage`/`OptionCandidate`
 * 结构上都满足这里要求的最小形状，可以直接传入，不需要额外转换。
 */

import type { PercentBox } from "./extractImages.ts";
import type { ParsedQuestion, QuestionSpan } from "./parseQuestions.ts";

/** 一张图片参与归属判断所需的最小形状——`ExtractedImage`/`OptionCandidate` 都满足。 */
export interface PositionedImage {
  pageNumber: number;
  box: PercentBox;
}

export interface QuestionImageAssociation<TImage extends PositionedImage> {
  question: ParsedQuestion;
  images: TImage[];
}

interface PagePosition {
  pageNumber: number;
  y: number;
}

/** 阅读顺序意义上的"不晚于"——先比页码，同页再比 y（百分比坐标，从页面顶部往下量，
 * 数值越小越靠前）。 */
function isAtOrBefore(a: PagePosition, b: PagePosition): boolean {
  if (a.pageNumber !== b.pageNumber) return a.pageNumber < b.pageNumber;
  return a.y <= b.y;
}

/**
 * 把一批图片按坐标归属到题目列表——返回值与 `questions` 一一对应、保持原有顺序，
 * 每一项带上归属到它的全部图片（顺序与传入 `images` 的顺序一致，不额外排序）。
 *
 * 没有 `span`（调用方没有提供 `lineSpans` 给 `parseQuestions()`）的题目永远分不到
 * 图片——找不到归属的图片直接被跳过、不强行分给一个不相关的题目（宁可漏归，不能
 * 错归，呼应 08b 文档"归组结果是假设，交给视觉路径确认"的一贯态度）。
 */
export function associateImagesToQuestions<TImage extends PositionedImage>(
  images: readonly TImage[],
  questions: readonly ParsedQuestion[],
): QuestionImageAssociation<TImage>[] {
  const associations: QuestionImageAssociation<TImage>[] = questions.map((question) => ({
    question,
    images: [],
  }));

  // 只保留有 span 的题目参与归属判断，且必须保持在 questions 里的原始（阅读）顺序——
  // 后面"找最后一个起点不晚于图片位置的题目"这个扫描依赖这个顺序单调。
  const candidates: { index: number; span: QuestionSpan }[] = [];
  questions.forEach((question, index) => {
    if (question.span) candidates.push({ index, span: question.span });
  });

  for (const image of images) {
    const imagePosition: PagePosition = { pageNumber: image.pageNumber, y: image.box.y };
    let owner: number | null = null;
    for (const { index, span } of candidates) {
      const start: PagePosition = { pageNumber: span.pageNumberStart, y: span.yStart };
      if (isAtOrBefore(start, imagePosition)) owner = index;
      else break; // candidates 按阅读顺序排列，后面题目的起点只会更晚，可以提前退出
    }
    if (owner !== null) associations[owner]?.images.push(image);
  }

  return associations;
}
