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
 *   `confidence` / `answerSource`
 * - `serialize_parsed_image`：`imageId` / `pageNumber` / `x` / `y` / `width` / `height` /
 *   `nativeWidth` / `nativeHeight` / `roleHint` / `optionKey` / `kind` / `label`
 * - `serialize_parsed_option`：`key` / `content`（`imageRef` 仅在非空时出现）
 * - `deserialize_parse_result` 顶层：`source` / `contentKind?` / `sections` / `questions`
 * - `deserialize_parsed_section`：`ordinal` / `label` / `subject` / `isQuestionSection` /
 *   `pageFrom?` / `pageTo?`
 */

import {
  associateImagesToQuestions,
  parseQuestions,
  parseSections,
  type AnswerSource,
  type LineSpan,
  type PageBreak,
  type ParsedQuestionType,
} from "@jianti/domain";

import type { PageArtifacts } from "./buildPageArtifacts";

// ── 线上格式（键名逐字段对照 parse_result_json.py，见文件头）──────────

/** `serialize_parsed_option`。`imageRef` 只在有值时出现，这里显式留成可选。 */
export interface TextParseResultOption {
  key: string;
  content: string;
  imageRef?: string | null;
}

/** `serialize_parsed_image`。`roleHint`/`optionKey`/`kind`/`label` 是视觉路径/人工审核
 * 才能定的字段，纯几何路径恒为 `null`——后端 `deserialize_parsed_image` 对它们用
 * `.get()`，缺省即 `None`，因此显式写 `null` 与省略等价，这里选择显式写出以免下游
 * 误以为"字段不存在"。 */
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
}

// ── 整卷文本拼接 ─────────────────────────────────────────────

/** 页间分隔符——与 `Array.prototype.join("\n")` 的实际行为对齐（见文件头的 +1 说明）。 */
const PAGE_SEPARATOR = "\n";

export interface AssembledDocumentText {
  /** 逐页文本按 `"\n"` 拼成的整卷文本——`parseSections`/`parseQuestions` 的输入。 */
  fullText: string;
  /** 每页在 `fullText` 里的起始偏移量——`parseQuestions` 反查题目页码用。 */
  pageBreaks: PageBreak[];
  /** 全部页的阅读顺序行，偏移量已换算成 `fullText` 里的绝对位置——图片归属用。 */
  lineSpans: LineSpan[];
  /** 全部页的图片（按页码升序）——`associateImagesToQuestions` 的输入。 */
  images: PageArtifacts["images"];
}

/**
 * 把逐页产物拼成整卷文本与两套偏移量表。按 `pageNumber` 升序处理（不信任调用方的
 * 顺序）：`parseSections` 的题号回退推断、`pageBreaks` 的单调性都假定页码递增。
 */
export function assembleDocumentText(
  pages: readonly PageArtifacts[],
): AssembledDocumentText {
  const ordered = [...pages].sort((a, b) => a.pageNumber - b.pageNumber);

  const fullTextParts: string[] = [];
  const pageBreaks: PageBreak[] = [];
  const lineSpans: LineSpan[] = [];
  const images: PageArtifacts["images"] = [];
  let cursor = 0;

  for (const page of ordered) {
    pageBreaks.push({ pageNumber: page.pageNumber, startOffset: cursor });
    for (const line of page.lines) {
      lineSpans.push({
        pageNumber: page.pageNumber,
        startOffset: cursor + line.startOffset,
        endOffset: cursor + line.startOffset + line.text.length,
        y: line.y,
        xStart: line.xStart,
        xEnd: line.xEnd,
      });
    }
    fullTextParts.push(page.text);
    images.push(...page.images);
    cursor += page.text.length + PAGE_SEPARATOR.length;
  }

  return { fullText: fullTextParts.join(PAGE_SEPARATOR), pageBreaks, lineSpans, images };
}

// ── 装配入口 ─────────────────────────────────────────────────

/**
 * 逐页产物 → `textParseResult`。等价于 `run-path-a.ts` 主循环之后的全部步骤：
 * 拼整卷文本 → `parseSections` → `parseQuestions` → `associateImagesToQuestions`
 * → 映射成线上 camelCase 形状。
 *
 * 图片归属用坐标（`associateImagesToQuestions`，08b §4.5）而不是视觉确认——`roleHint`/
 * `optionKey`/`kind`/`label` 四个"这张图是什么"的字段留给视觉路径与人工审核，纯几何
 * 阶段一律 `null`，与 `run-path-a.ts` 的取值一致。
 */
export function buildTextParseResult(pages: readonly PageArtifacts[]): TextParseResult {
  const { fullText, pageBreaks, lineSpans, images } = assembleDocumentText(pages);

  const sections = parseSections(fullText);
  const parsedQuestions = parseQuestions(fullText, sections, pageBreaks, lineSpans);
  const associations = associateImagesToQuestions(images, parsedQuestions);

  const questions: TextParseResultQuestion[] = associations.map(({ question, images: owned }) => ({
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
    images: owned.map((image) => ({
      imageId: image.imageId,
      pageNumber: image.pageNumber,
      x: image.box.x,
      y: image.box.y,
      width: image.box.width,
      height: image.box.height,
      nativeWidth: image.nativeWidth,
      nativeHeight: image.nativeHeight,
      roleHint: null,
      optionKey: null,
      kind: null,
      label: null,
    })),
    tags: [],
    confidence: 1.0,
    answerSource: question.answerSource,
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
  };
}
