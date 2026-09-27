/**
 * 路径 A 的整卷流水线——教师端上传（`apps/teacher/.../buildTextParseResult.ts`）与 Node 基准脚本
 * （`scripts/run-path-a.ts`）共用这一个入口，保证浏览器上送的 `textParseResult` 与基准产出同一份东西：
 *
 * 整卷文本 → `parseSections` → `parseQuestionsDetailed`（题目、材料、诊断、逐题原始行布局，框只按文字行 +
 * 同页延伸）→ 题目、材料、节标记排成阅读顺序 → `classifyImageZones`（10e：图片归题目 / 材料，或进空档
 * `looseImages`；题目的图再分题图 / 答案图，见 `imageZones.ts`）→ `fitSpansToImages`（本页最后一块并上本题
 * **题面区**的图、只有图片的页补一个题面框，见 `regionBoxes.ts`；空档图与答案图不并）→ `retreatAboveImages`
 * （题面框的下沿收回到空档图之前）。
 *
 * 只做编排，不发明规则；调用方只负责把逐页的文字/行位置/图片拼好传进来，再映射成线上 camelCase。
 * 逐页 → 整卷的拼接（含整卷层面的页眉页脚剔除）也在这里：`assembleTextLayerPages`。
 */

import type { PagePosition, PositionedImage } from "./associateImages.ts";
import {
  classifyImageZones,
  type LooseImageReason,
  type LooseImageSuggestion,
  type OwnedImageZone,
  type ZoneBlock,
} from "./imageZones.ts";
import {
  lineSpansForPage,
  parseQuestionsDetailed,
  type LineSpan,
  type PageBreak,
  type ParseDiagnostic,
  type ParsedMaterial,
  type ParsedQuestion,
  type QuestionPartSpan,
  type QuestionSpan,
} from "./parseQuestions.ts";
import { parseSections, type ParsedSection } from "./parseSections.ts";
import { removeRepeatedPageFurniture, type ReadingOrderPage } from "./readingOrder.ts";
import { fitSpansToImages, retreatAboveImages, SPAN_Y_PADDING } from "./regionBoxes.ts";

export interface TextLayerDocumentInput<TImage extends PositionedImage> {
  /** 逐页阅读顺序文本按 `"\n"` 拼成的整卷文本。 */
  fullText: string;
  pageBreaks: readonly PageBreak[];
  /** 整卷绝对偏移量的行位置（`lineSpansForPage` 逐页换算后拼接）。 */
  lineSpans: readonly LineSpan[];
  /** 全部页的图片（`extractImages` 的输出，或满足 `PositionedImage` 的任意形状）。 */
  images: readonly TImage[];
}

/** 10e：空档图上方 / 下方那道题（按节名 + 题号定位，与 `questions[*]` 同一口径）。 */
export interface LooseImageNeighbor {
  sectionLabel: string;
  number: string;
}

/** 10e §1.3：空档里的一张图——不归任何题，交给教师绑定到题 / 共用材料，或忽略。 */
export interface LooseImage<TImage extends PositionedImage> {
  image: TImage;
  /** 空档上方那道题（节首时为 `null`）。 */
  before: LooseImageNeighbor | null;
  /** 空档下方那道题（卷末时为 `null`）。 */
  after: LooseImageNeighbor | null;
  /** 下一题题干带引用提示词时为 `"after"`——只是建议，不自动绑。 */
  suggested: LooseImageSuggestion;
  reason: LooseImageReason;
}

export interface TextLayerDocument<TImage extends PositionedImage> {
  sections: ParsedSection[];
  /** 题目（`spans` 已并上题面区的图）与归属给它的图片，保持题目原有顺序。`zones` 与 `images` 一一对应
   * （10e：`inline`/`question` 是题图，`answer` 是答案区里的图，上送时 `roleHint = "answer"`，见 `roleHintOf`）。 */
  questions: { question: ParsedQuestion; images: TImage[]; zones: OwnedImageZone[] }[];
  /** 材料（`spans` 已并上图片）。落在材料范围里的图片归材料，不出现在任何题目的 `images` 里。 */
  materials: ParsedMaterial[];
  diagnostics: ParseDiagnostic[];
  /** 10e：空档里的图，按传入 `images` 的顺序。不出现在任何题目 / 材料里，也不并进任何框。 */
  looseImages: LooseImage<TImage>[];
}

/** 页间分隔符——逐页文本用 `"\n"` 相连，第 k+1 页的起点 = 前面各页文本长度之和 + k。 */
const PAGE_SEPARATOR = "\n";

export interface AssembledTextLayer {
  /** 逐页文本（已剔除整卷重复的页眉页脚）按 `"\n"` 拼成的整卷文本。 */
  fullText: string;
  pageBreaks: PageBreak[];
  lineSpans: LineSpan[];
  /** 剔除页眉页脚之后的逐页结果（按页码升序）。 */
  pages: ReadingOrderPage[];
  /** 被当成页眉页脚剔掉的行（`removeRepeatedPageFurniture`），便于核对。 */
  removedFurniture: { pageNumber: number; text: string }[];
}

/**
 * 逐页阅读顺序结果 → 整卷文本 + 分页偏移 + 行位置。先按页码升序（不信任调用方顺序：题号回退推断与
 * `pageBreaks` 单调性都假定页码递增），再整卷剔除重复的页眉页脚（`readingOrder.ts::removeRepeatedPageFurniture`，
 * 逐页那一层只能认页码形状，看不到别的页），最后拼接。教师端 `buildTextParseResult.ts::assembleDocumentText`、
 * `scripts/run-path-a.ts` 与真卷测试都走这里。
 */
export function assembleTextLayerPages(pages: readonly ReadingOrderPage[]): AssembledTextLayer {
  const ordered = [...pages].sort((a, b) => a.pageNumber - b.pageNumber);
  const { pages: cleaned, removed } = removeRepeatedPageFurniture(ordered);
  const pageBreaks: PageBreak[] = [];
  const lineSpans: LineSpan[] = [];
  let cursor = 0;
  for (const page of cleaned) {
    pageBreaks.push({ pageNumber: page.pageNumber, startOffset: cursor });
    lineSpans.push(...lineSpansForPage(page.pageNumber, cursor, page.lines));
    cursor += page.text.length + PAGE_SEPARATOR.length;
  }
  return {
    fullText: cleaned.map((page) => page.text).join(PAGE_SEPARATOR),
    pageBreaks,
    lineSpans,
    pages: cleaned,
    removedFurniture: removed,
  };
}

type Owner = { kind: "question"; index: number } | { kind: "material"; index: number };

/** 材料在阅读顺序上的起点：它第一个框的上沿（首行行顶再往上留白 0.6），没有框时退回 `QuestionSpan` 的起始基线
 * （10d 起的口径不变）。题目的起点由 `imageZones.ts` 按原始行布局取（首行行顶），不走这里。 */
function startOf(spans: readonly QuestionPartSpan[], span: QuestionSpan | null): PagePosition | null {
  const first = spans[0];
  if (first) return { pageNumber: first.pageNumber, y: first.bbox.y };
  return span ? { pageNumber: span.pageNumberStart, y: span.yStart } : null;
}

/** 节标记的起点：本节第一行（节从行中间开始时就是那一行）的行顶；本节一行文字都没有时为 `null`。
 * `lineSpans` 按 `startOffset` 升序（`assembleTextLayerPages` 的约定）。 */
function sectionStartOf(
  lineSpans: readonly LineSpan[],
  startOffset: number,
  endOffset: number,
): PagePosition | null {
  for (const span of lineSpans) {
    if (span.endOffset <= startOffset) continue;
    if (span.startOffset >= endOffset) return null;
    return { pageNumber: span.pageNumber, y: span.yTop ?? span.y };
  }
  return null;
}

type BlockTarget = Owner | { kind: "section" };

export function parseTextLayerDocument<TImage extends PositionedImage>(
  input: TextLayerDocumentInput<TImage>,
): TextLayerDocument<TImage> {
  const sections = parseSections(input.fullText);
  const { questions, materials, diagnostics, layouts } = parseQuestionsDetailed(
    input.fullText,
    sections,
    input.pageBreaks,
    input.lineSpans,
  );

  // 阅读顺序：`materials[i].insertBefore` 是它后面第一道题的下标（材料本身已按阅读顺序排列）。
  const owners: Owner[] = [];
  let nextMaterial = 0;
  for (let q = 0; q <= questions.length; q++) {
    while (nextMaterial < materials.length && (materials[nextMaterial]?.insertBefore ?? Infinity) <= q) {
      owners.push({ kind: "material", index: nextMaterial });
      nextMaterial += 1;
    }
    if (q < questions.length) owners.push({ kind: "question", index: q });
  }
  while (nextMaterial < materials.length) {
    owners.push({ kind: "material", index: nextMaterial });
    nextMaterial += 1;
  }

  // 分区用的块：节标记排在最前——`classifyImageZones` 里起点相同的块排在后面的优先当主人，结构推断出的节
  // 从第一个题号开始，那一行上的图应归题目、不算节首。
  const blocks: ZoneBlock[] = [];
  const targets: BlockTarget[] = [];
  sections.forEach((section, index) => {
    const end = sections[index + 1]?.startOffset ?? input.fullText.length;
    blocks.push({
      kind: "section",
      start: sectionStartOf(input.lineSpans, section.startOffset, end),
      isQuestionSection: section.isQuestionSection,
    });
    targets.push({ kind: "section" });
  });
  for (const owner of owners) {
    if (owner.kind === "question") {
      blocks.push({
        kind: "question",
        layout: layouts[owner.index] ?? { anchor: null, lines: [] },
        stem: questions[owner.index]?.stem ?? "",
      });
    } else {
      const material = materials[owner.index];
      blocks.push({ kind: "material", start: material ? startOf(material.spans, material.span) : null });
    }
    targets.push(owner);
  }

  const questionImages: TImage[][] = questions.map(() => []);
  const questionZones: OwnedImageZone[][] = questions.map(() => []);
  const materialImages: TImage[][] = materials.map(() => []);
  const looseImages: LooseImage<TImage>[] = [];
  const neighborOf = (block: number | null): LooseImageNeighbor | null => {
    const target = block === null ? undefined : targets[block];
    const question = target?.kind === "question" ? questions[target.index] : undefined;
    return question ? { sectionLabel: question.sectionLabel, number: question.number } : null;
  };
  classifyImageZones(input.images, blocks).forEach((placement, i) => {
    const image = input.images[i];
    if (!image) return;
    if (placement.kind === "loose") {
      looseImages.push({
        image,
        before: neighborOf(placement.before),
        after: neighborOf(placement.after),
        suggested: placement.suggested,
        reason: placement.reason,
      });
      return;
    }
    if (placement.kind === "none") return;
    const target = targets[placement.block];
    if (placement.kind === "question" && target?.kind === "question") {
      questionImages[target.index]?.push(image);
      questionZones[target.index]?.push(placement.zone);
    } else if (placement.kind === "material" && target?.kind === "material") {
      materialImages[target.index]?.push(image);
    }
  });

  // 框并图只并题面区（题号行 / 题面）的图：答案图不撑大题面框，空档图不归任何题、哪个框都不并。
  const fitted = fitSpansToImages(
    owners.map((owner) => {
      if (owner.kind === "material") {
        return { spans: materials[owner.index]?.spans ?? [], images: materialImages[owner.index] ?? [] };
      }
      const zones = questionZones[owner.index] ?? [];
      return {
        spans: questions[owner.index]?.spans ?? [],
        images: (questionImages[owner.index] ?? []).filter((_, k) => zones[k] !== "answer"),
      };
    }),
  );
  owners.forEach((owner, i) => {
    const target = owner.kind === "question" ? questions[owner.index] : materials[owner.index];
    if (target) target.spans = fitted[i] ?? target.spans;
  });

  // 同页延伸只看文字，没有答案区的题（纯试卷）会一路延伸过两题之间的空档图——收回来，但不缩进本题这一页的
  // 题面文字与题图（`regionBoxes.ts` 第 4 步）。
  if (looseImages.length > 0) {
    const looseBoxes = looseImages.map((loose) => loose.image);
    questions.forEach((question, index) => {
      const lines = layouts[index]?.lines ?? [];
      const zones = questionZones[index] ?? [];
      const stemImages = (questionImages[index] ?? []).filter((_, k) => zones[k] !== "answer");
      const keepBottom = (pageNumber: number): number => {
        let bottom = -Infinity;
        for (const { band, part } of lines) {
          if (part === "question" && band.pageNumber === pageNumber) bottom = Math.max(bottom, band.bottom);
        }
        for (const image of stemImages) {
          if (image.pageNumber === pageNumber) bottom = Math.max(bottom, image.box.y + image.box.height);
        }
        return bottom + SPAN_Y_PADDING;
      };
      question.spans = retreatAboveImages(question.spans, keepBottom, looseBoxes);
    });
  }

  return {
    sections,
    questions: questions.map((question, index) => ({
      question,
      images: questionImages[index] ?? [],
      zones: questionZones[index] ?? [],
    })),
    materials,
    diagnostics,
    looseImages,
  };
}
