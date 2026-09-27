/**
 * 文档级装配器——把逐页的路径 A 产物（`buildPageArtifacts` 的输出）拼成后端
 * `POST /documents/{id}/queue` 要的 `textParseResult`，即
 * `documents.text_parse_result` 那一列的 JSON。
 *
 * ## 组成方式与 `frontend/packages/domain/scripts/run-path-a.ts` 逐行对齐
 *
 * 那个脚本是路径 A 的 Node 基准实现，产出同形状的 JSON 给 `backend/scripts/bench_08b.py`
 * 直接写库。本模块是它的浏览器侧等价物，**只有两处**不同，都是环境差异而非逻辑差异：
 *
 * 1. 页文本与行位置来自已经渲染并 `buildPageArtifacts()` 过的页面，不再自己读 PDF；
 * 2. 图片坐标随页产物一起带出（`run-path-a.ts` 现场调 `extractImages`，本模块直接用）。
 *
 * 其余全部照搬，尤其这三处最容易写歪的地方：
 *
 * - **整卷文本的拼接约定**：逐页文本用 `"\n"` 相连，游标累加 `cursor += pageText.length + 1`
 *   （那多出来的 1 就是被 `join("\n")` 补上的分隔符）。少了这个 +1，第二页起的所有
 *   `startOffset` 都会偏一位，题号锚点定位与图片归属会连锁错位，且不会有任何报错。
 * - **`lineSpans` 的绝对偏移量**：`PositionedLine.startOffset` 是行在**本页文本内**的
 *   相对偏移，必须加上这一页在整卷文本里的起点 `cursor`。
 * - **`sourcePages`**：路径 A 单页切题，恒为 `[question.pageNumber]`。
 *
 * ## 字段名为什么是手写 camelCase
 *
 * 后端 `jianti_domains/ingestion/parse_result_json.py` 里这一组字段名是**手写**的
 * camelCase（不经过 FastAPI 的 `alias_generator=to_camel`，因为这份 JSON 是
 * `documents.text_parse_result`/`question_extraction_variants.payload` 与前端三方共用的
 * 落库格式）。本文件下方的类型定义逐字段对照那个序列化器写出来，测试再断言一遍键集合——
 * 后端一旦改名（比如 `sectionLabel` → `section_label`），这里会立刻红。
 *
 * 序列化器原文（`parse_result_json.py`）：
 * - `serialize_parsed_question`：`sectionLabel` / `number` / `type` / `stem` / `options` /
 *   `answer` / `analysis` / `score` / `pageNumber` / `sourcePages` / `images` / `tags` /
 *   `confidence` / `answerSource` / `spans`（10d §1.1，可选，缺省为空）
 * - `serialize_parsed_image`：`imageId` / `pageNumber` / `x` / `y` / `width` / `height` /
 *   `nativeWidth` / `nativeHeight` / `roleHint` / `optionKey` / `kind` / `label`
 * - `serialize_parsed_option`：`key` / `content`（`imageRef` 仅在非空时出现）
 * - `deserialize_parse_result` 顶层：`source` / `contentKind?` / `sections` / `questions` /
 *   `diagnostics`（10d §1.1，可选，缺省为空）/ `materials`（10d §三，可选，缺省为空）
 * - 10d §1.1 的 `spans[*]`：`pageNumber` / `part` / `bbox{x,y,width,height}`；`diagnostics[*]`：
 *   `kind` / `sectionLabel` / `number` / `pageNumber` / `y` / `text`
 * - 10d §三 的 `materials[*]`：`materialKey` / `sectionLabel` / `content` / `pageNumber` / `spans` /
 *   `memberNumbers` / `origin`
 * - 10e §1.3 的顶层 `looseImages[*]`（可选，缺省为空）：`imageId` / `pageNumber` / `bbox{x,y,width,height}` /
 *   `nativeWidth` / `nativeHeight` / `before` / `after`（`{sectionLabel, number}` 或 `null`）/ `suggested` / `reason`；
 *   `questions[*].images[*].roleHint` 在答案区的图上为 `"answer"`
 * - `deserialize_parsed_section`：`ordinal` / `label` / `subject` / `isQuestionSection` /
 *   `pageFrom?` / `pageTo?`
 */

import {
  assembleTextLayerPages,
  parseTextLayerDocument,
  roleHintOf,
  type AnswerSource,
  type LineSpan,
  type LooseImageReason,
  type LooseImageSuggestion,
  type MaterialOrigin,
  type PageBreak,
  type ParseDiagnosticKind,
  type ParsedQuestionType,
  type QuestionPart,
} from "@jianti/domain";

import type { PageArtifacts } from "./buildPageArtifacts";

// ── 线上格式（键名逐字段对照 parse_result_json.py，见文件头）──────────

/** `serialize_parsed_option`。`imageRef` 只在有值时出现，这里显式留成可选。 */
export interface TextParseResultOption {
  key: string;
  content: string;
  imageRef?: string | null;
}

/** `serialize_parsed_image`。`optionKey`/`kind`/`label` 是视觉路径/人工审核才能定的字段，
 * 纯几何路径恒为 `null`——后端 `deserialize_parsed_image` 对它们用 `.get()`，缺省即 `None`，
 * 因此显式写 `null` 与省略等价，这里选择显式写出以免下游误以为"字段不存在"。`roleHint`
 * 10e 起由路径 A 的图片分区给出：答案区里的图为 `"answer"`（落库为答案图，组卷只进解析卷），
 * 其余为 `null`（题图）。 */
export interface TextParseResultImage {
  imageId: string;
  pageNumber: number;
  x: number;
  y: number;
  width: number;
  height: number;
  nativeWidth: number | null;
  nativeHeight: number | null;
  roleHint: string | null;
  optionKey: string | null;
  kind: string | null;
  label: string | null;
}

/** 10d §1.1：一道题在某一页某一段（题面 / 答案区）的框，0-100 百分比、原点左上。 */
export interface TextParseResultSpan {
  pageNumber: number;
  part: QuestionPart;
  bbox: { x: number; y: number; width: number; height: number };
}

/** 10d §1.1：路径 A 的解析诊断（疑似吞题 / 疑似漏识别题号）。 */
export interface TextParseResultDiagnostic {
  kind: ParseDiagnosticKind;
  sectionLabel: string;
  number: string | null;
  pageNumber: number;
  y: number;
  text: string;
}

/** 10d §三：一则阅读材料。`spans[*].part` 恒为 `"question"`。 */
export interface TextParseResultMaterial {
  materialKey: string;
  sectionLabel: string;
  content: string;
  pageNumber: number;
  spans: TextParseResultSpan[];
  memberNumbers: string[];
  origin: MaterialOrigin;
}

/** 10e §1.3：空档图上方 / 下方那道题。 */
export interface TextParseResultNeighbor {
  sectionLabel: string;
  number: string;
}

/** 10e §1.3：顶层 `looseImages[*]`——空档里的图，不归任何题，等教师在审核台绑定或忽略。 */
export interface TextParseResultLooseImage {
  imageId: string;
  pageNumber: number;
  bbox: { x: number; y: number; width: number; height: number };
  nativeWidth: number | null;
  nativeHeight: number | null;
  before: TextParseResultNeighbor | null;
  after: TextParseResultNeighbor | null;
  suggested: LooseImageSuggestion;
  reason: LooseImageReason;
}

/** `serialize_parsed_question`。 */
export interface TextParseResultQuestion {
  sectionLabel: string;
  number: string;
  type: ParsedQuestionType;
  stem: string;
  options: TextParseResultOption[];
  answer: string;
  analysis: string;
  score: number | null;
  pageNumber: number;
  sourcePages: number[];
  images: TextParseResultImage[];
  tags: string[];
  confidence: number;
  answerSource: AnswerSource | null;
  spans: TextParseResultSpan[];
}

/** `deserialize_parsed_section`。`pageFrom`/`pageTo` 是可选字段——路径 A 不在节上算页范围
 * （那是视觉路径/交叉校验的活儿），照 `run-path-a.ts` 省略不写。 */
export interface TextParseResultSection {
  ordinal: number;
  label: string;
  subject: string | null;
  isQuestionSection: boolean;
}

/** `deserialize_parse_result` 的顶层形状。`contentKind` 是跨路径判定（08b：不该由单条
 * 路径的产出强制填），`run-path-a.ts` 也不写——这里同样省略。 */
export interface TextParseResult {
  source: "text";
  sections: TextParseResultSection[];
  questions: TextParseResultQuestion[];
  diagnostics: TextParseResultDiagnostic[];
  materials: TextParseResultMaterial[];
  looseImages: TextParseResultLooseImage[];
}

// ── 整卷文本拼接 ─────────────────────────────────────────────

export interface AssembledDocumentText {
  /** 逐页文本按 `"\n"` 拼成的整卷文本——`parseSections`/`parseQuestions` 的输入。 */
  fullText: string;
  /** 每页在 `fullText` 里的起始偏移量——`parseQuestions` 反查题目页码用。 */
  pageBreaks: PageBreak[];
  /** 全部页的阅读顺序行，偏移量已换算成 `fullText` 里的绝对位置——图片归属用。 */
  lineSpans: LineSpan[];
  /** 全部页的图片（按页码升序）——`associateImagesToQuestions` 的输入。 */
  images: PageArtifacts["images"];
  /** 整卷层面被当成页眉页脚剔掉的行（10d：重复出现在各页同一高度的行，见 `@jianti/domain`
   * `removeRepeatedPageFurniture`）。逐页上送的 `textLayer` 在渲染时就发出去了，不受这一步影响。 */
  removedFurniture: { pageNumber: number; text: string }[];
}

/**
 * 把逐页产物拼成整卷文本与两套偏移量表。按 `pageNumber` 升序处理（不信任调用方的
 * 顺序）：`parseSections` 的题号回退推断、`pageBreaks` 的单调性都假定页码递增。
 * 拼接本身（含整卷剔除重复页眉页脚、行位置换算）走 `@jianti/domain` 的 `assembleTextLayerPages`，
 * 与 `run-path-a.ts` 同一个实现。
 */
export function assembleDocumentText(
  pages: readonly PageArtifacts[],
): AssembledDocumentText {
  const ordered = [...pages].sort((a, b) => a.pageNumber - b.pageNumber);
  const { fullText, pageBreaks, lineSpans, removedFurniture } = assembleTextLayerPages(ordered);
  const images: PageArtifacts["images"] = ordered.flatMap((page) => page.images);
  return { fullText, pageBreaks, lineSpans, images, removedFurniture };
}

// ── 装配入口 ─────────────────────────────────────────────────

/**
 * 逐页产物 → `textParseResult`。等价于 `run-path-a.ts` 主循环之后的全部步骤：
 * 拼整卷文本 → `parseTextLayerDocument`（`@jianti/domain` 的整卷流水线：切节、切题、材料、诊断、图片分区、
 * 框并图，两边共用）→ 映射成线上 camelCase 形状（含 10d 的逐题 `spans`、顶层 `diagnostics` 与 `materials`，
 * 10e 的顶层 `looseImages` 与图片 `roleHint`）。
 *
 * 图片归属用坐标（10e：`classifyImageZones` 按原始文字行分题号行 / 题面 / 答案区 / 空档）而不是视觉确认——
 * `optionKey`/`kind`/`label` 三个"这张图是什么"的字段留给视觉路径与人工审核，纯几何阶段一律 `null`；
 * `roleHint` 只区分答案图（`"answer"`）与题图（`null`）。取值与 `run-path-a.ts` 一致。
 */
export function buildTextParseResult(pages: readonly PageArtifacts[]): TextParseResult {
  const { fullText, pageBreaks, lineSpans, images } = assembleDocumentText(pages);

  const {
    sections,
    questions: associations,
    materials,
    diagnostics,
    looseImages,
  } = parseTextLayerDocument({ fullText, pageBreaks, lineSpans, images });

  const questions: TextParseResultQuestion[] = associations.map(({ question, images: owned, zones }) => ({
    sectionLabel: question.sectionLabel,
    number: question.number,
    type: question.type,
    stem: question.stem,
    options: question.options.map((option) => ({ key: option.key, content: option.content })),
    answer: question.answer,
    analysis: question.analysis,
    score: question.score,
    pageNumber: question.pageNumber,
    sourcePages: [question.pageNumber],
    images: owned.map((image, index) => ({
      imageId: image.imageId,
      pageNumber: image.pageNumber,
      x: image.box.x,
      y: image.box.y,
      width: image.box.width,
      height: image.box.height,
      nativeWidth: image.nativeWidth,
      nativeHeight: image.nativeHeight,
      roleHint: roleHintOf(zones[index] ?? "question"),
      optionKey: null,
      kind: null,
      label: null,
    })),
    tags: [],
    confidence: 1.0,
    answerSource: question.answerSource,
    spans: question.spans.map((span) => ({
      pageNumber: span.pageNumber,
      part: span.part,
      bbox: { x: span.bbox.x, y: span.bbox.y, width: span.bbox.width, height: span.bbox.height },
    })),
  }));

  return {
    source: "text",
    sections: sections.map((section) => ({
      ordinal: section.ordinal,
      label: section.label,
      subject: section.subject,
      isQuestionSection: section.isQuestionSection,
    })),
    questions,
    diagnostics: diagnostics.map((diagnostic) => ({
      kind: diagnostic.kind,
      sectionLabel: diagnostic.sectionLabel,
      number: diagnostic.number,
      pageNumber: diagnostic.pageNumber,
      y: diagnostic.y,
      text: diagnostic.text,
    })),
    materials: materials.map((material) => ({
      materialKey: material.materialKey,
      sectionLabel: material.sectionLabel,
      content: material.content,
      pageNumber: material.pageNumber,
      spans: material.spans.map((span) => ({
        pageNumber: span.pageNumber,
        part: span.part,
        bbox: { x: span.bbox.x, y: span.bbox.y, width: span.bbox.width, height: span.bbox.height },
      })),
      memberNumbers: [...material.memberNumbers],
      origin: material.origin,
    })),
    looseImages: looseImages.map(({ image, before, after, suggested, reason }) => ({
      imageId: image.imageId,
      pageNumber: image.pageNumber,
      bbox: { x: image.box.x, y: image.box.y, width: image.box.width, height: image.box.height },
      nativeWidth: image.nativeWidth,
      nativeHeight: image.nativeHeight,
      before: before ? { sectionLabel: before.sectionLabel, number: before.number } : null,
      after: after ? { sectionLabel: after.sectionLabel, number: after.number } : null,
      suggested,
      reason,
    })),
  };
}
