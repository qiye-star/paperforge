/**
 * 文档级装配器契约——docs/rebuild/10 §2.3 第 6 步、08b §5。
 *
 * 这里测的是**后端实际会收到的那份 JSON**：字段名逐个对照
 * `backend/packages/jianti-domains/src/jianti_domains/ingestion/parse_result_json.py`
 * 的序列化器写死（下方 `SECTION_KEYS`/`QUESTION_KEYS`/`IMAGE_KEYS`/`OPTION_KEYS` 四个
 * 数组就是那份契约的镜像，后端一改名这里立刻红）。夹具不是手拼的 `PageArtifacts`
 * 字面量，而是真的走一遍 `buildPageArtifacts`——两页假 pdf.js page（各自
 * `getTextContent()`/`getOperatorList()`）→ 逐页产物 → `buildTextParseResult`，
 * 把 T11 的整条链路端到端串起来验一遍。
 *
 * 页码/偏移量的两个坑在这里被钉死：
 * 1. 整卷文本用 `"\n"` 拼接，第二页的起点是 `第一页文本长度 + 1`（`join("\n")` 补的那个
 *    字符）——少这个 +1，第二页起所有偏移量偏一位；
 * 2. `lineSpans` 里的偏移量必须是**整卷**绝对偏移（页内相对偏移 + 页起点），
 *    `associateImages.ts` 与 `parseQuestions.ts` 都按这个约定比较。
 */
import { OPS } from "pdfjs-dist";
import { describe, expect, it } from "vitest";

import {
  buildPageArtifacts,
  type PdfOperatorListLike,
  type PdfPageLike,
} from "./buildPageArtifacts";
import {
  assembleDocumentText,
  buildTextParseResult,
  type TextParseResult,
} from "./buildTextParseResult";

const PAGE_WIDTH = 594.95996;
const PAGE_HEIGHT = 841.91998;

/** `parse_result_json.py::deserialize_parsed_section` 的键（`pageFrom`/`pageTo` 可选，
 * 路径 A 不写）。 */
const SECTION_KEYS = ["ordinal", "label", "subject", "isQuestionSection"];

/** `parse_result_json.py::serialize_parsed_question` 的键，顺序与序列化器一致。 */
const QUESTION_KEYS = [
  "sectionLabel",
  "number",
  "type",
  "stem",
  "options",
  "answer",
  "analysis",
  "score",
  "pageNumber",
  "sourcePages",
  "images",
  "tags",
  "confidence",
  "answerSource",
];

/** `parse_result_json.py::serialize_parsed_image` 的键。 */
const IMAGE_KEYS = [
  "imageId",
  "pageNumber",
  "x",
  "y",
  "width",
  "height",
  "nativeWidth",
  "nativeHeight",
  "roleHint",
  "optionKey",
  "kind",
  "label",
];

/** `parse_result_json.py::serialize_parsed_option` 的键（`imageRef` 仅在非空时出现）。 */
const OPTION_KEYS = ["key", "content"];

function textItem(str: string, x: number, y: number, fontSize = 12): unknown {
  return { str, transform: [fontSize, 0, 0, fontSize, x, y], width: str.length * fontSize, height: fontSize };
}

/** 一张图片的 `save/transform/paintImageXObject/restore`（pt、原点左下）。 */
function imageOps(
  entries: readonly { imageId: string; x: number; y: number; width: number; height: number }[],
): PdfOperatorListLike {
  const fnArray: number[] = [];
  const argsArray: unknown[][] = [];
  for (const e of entries) {
    fnArray.push(OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore);
    argsArray.push([], [e.width, 0, 0, e.height, e.x, e.y], [e.imageId], []);
  }
  return { fnArray, argsArray };
}

function fakePage(items: readonly unknown[], ops: PdfOperatorListLike): PdfPageLike {
  return {
    view: [0, 0, PAGE_WIDTH, PAGE_HEIGHT],
    getTextContent: async () => ({ items }),
    getOperatorList: async () => ops,
    objs: { get: () => undefined, has: () => false },
  };
}

/** 第 1 页：题 1（行 y=780/760/740/720，都在页眉页脚剔除区之外）。 */
const PAGE1_ITEMS = [
  textItem("1.下列说法正确的是", 50, 780),
  textItem("A.甲物质B.乙物质C.丙物质D.丁物质", 50, 760),
  textItem("正确答案:A", 50, 740),
  textItem("解析:故选A。", 50, 720),
];

/** 第 2 页：题 2。 */
const PAGE2_ITEMS = [
  textItem("2.第二题题干内容如下", 50, 780),
  textItem("A.甲物质B.乙物质C.丙物质D.丁物质", 50, 760),
  textItem("正确答案:B", 50, 740),
  textItem("解析:结合上文可知故选B。", 50, 720),
];

/** 第 1 页两张图：`img_above` 在题 1 锚点之上（应被丢弃），`img_q1` 在题 1 锚点之下
 * （应归题 1）。 */
const PAGE1_IMAGES = imageOps([
  { imageId: "img_above", x: 73, y: 800, width: 100, height: 20 },
  { imageId: "img_q1", x: 73, y: 100, width: 197, height: 134 },
]);

/** 第 2 页一张图，落在题 2 锚点之下（应归题 2）。 */
const PAGE2_IMAGES = imageOps([{ imageId: "img_q2", x: 86, y: 300, width: 71, height: 46 }]);

async function buildFixture(): Promise<{
  page1: Awaited<ReturnType<typeof buildPageArtifacts>>;
  page2: Awaited<ReturnType<typeof buildPageArtifacts>>;
}> {
  const page1 = await buildPageArtifacts({
    page: fakePage(PAGE1_ITEMS, PAGE1_IMAGES),
    pageNumber: 1,
  });
  const page2 = await buildPageArtifacts({
    page: fakePage(PAGE2_ITEMS, PAGE2_IMAGES),
    pageNumber: 2,
  });
  return { page1, page2 };
}

describe("整卷文本拼接与偏移量", () => {
  it("页间用 \\n 相连，第二页起点 = 第一页文本长度 + 1", async () => {
    const { page1, page2 } = await buildFixture();
    const assembled = assembleDocumentText([page1, page2]);

    expect(assembled.fullText).toBe(`${page1.text}\n${page2.text}`);
    expect(assembled.pageBreaks).toEqual([
      { pageNumber: 1, startOffset: 0 },
      { pageNumber: 2, startOffset: page1.text.length + 1 },
    ]);
    // 少了那个 +1，第二页的起点会等于 page1.text.length——这条断言就是为它准备的。
    expect(assembled.pageBreaks[1]?.startOffset).not.toBe(page1.text.length);
  });

  it("lineSpans 的偏移量换算成整卷绝对位置", async () => {
    const { page1, page2 } = await buildFixture();
    const assembled = assembleDocumentText([page1, page2]);

    const page2First = assembled.lineSpans.find((span) => span.pageNumber === 2);
    expect(page2First).toBeDefined();
    // 第 2 页第一行的绝对偏移 = 第 2 页起点 + 该行页内相对偏移（第 2 页第一行的相对偏移为 0）。
    expect(page2First?.startOffset).toBe(page1.text.length + 1);
    // 行文本能从整卷文本里原样切出来——偏移量算错时这里会切出别的字符。
    expect(assembled.fullText.slice(page2First?.startOffset, page2First?.endOffset)).toBe(
      "2.第二题题干内容如下",
    );

    // 传入顺序被打乱也要按页码升序拼接（parseSections 的题号回退假定递增）。
    expect(assembleDocumentText([page2, page1]).fullText).toBe(assembled.fullText);
  });
});

describe("textParseResult 的字段名与取值", () => {
  it("顶层只有 source/sections/questions，且 source 恒为 text", async () => {
    const { page1, page2 } = await buildFixture();
    const result = buildTextParseResult([page1, page2]);

    expect(Object.keys(result)).toEqual(["source", "sections", "questions"]);
    expect(result.source).toBe("text");
  });

  it("两页各解析出一道题，页码/节标签/答案来源正确", async () => {
    const { page1, page2 } = await buildFixture();
    const result = buildTextParseResult([page1, page2]);

    expect(result.questions).toHaveLength(2);
    expect(result.questions.map((q) => q.number)).toEqual(["1", "2"]);
    expect(result.questions.map((q) => q.pageNumber)).toEqual([1, 2]);
    expect(result.questions.map((q) => q.sourcePages)).toEqual([[1], [2]]);
    expect(result.questions.map((q) => q.type)).toEqual(["single", "single"]);
    expect(result.questions.map((q) => q.sectionLabel)).toEqual(["default", "default"]);
    // 直读到的文字答案标记 original（回抽的才标 inferred，见 parseQuestions.ts）。
    expect(result.questions.map((q) => q.answerSource)).toEqual(["original", "original"]);
    expect(result.questions[0]?.tags).toEqual([]);
    expect(result.questions[0]?.confidence).toBe(1);
    expect(result.sections[0]?.label).toBe("default");
  });

  it("键集合与 parse_result_json.py 的序列化器逐字一致（JSON 往返后仍成立）", async () => {
    const { page1, page2 } = await buildFixture();
    const result = buildTextParseResult([page1, page2]);

    // 走一遍 JSON 往返：`undefined` 值的键会被 stringify 悄悄丢掉，往返后仍相等才算
    // 真的与后端序列化器形状一致（后端收到的是 JSON，不是 JS 对象）。
    const wire = JSON.parse(JSON.stringify(result)) as TextParseResult;

    expect(Object.keys(wire.sections[0] ?? {})).toEqual(SECTION_KEYS);
    for (const question of wire.questions) {
      expect(Object.keys(question)).toEqual(QUESTION_KEYS);
      for (const option of question.options) {
        expect(Object.keys(option)).toEqual(OPTION_KEYS);
      }
      for (const image of question.images) {
        expect(Object.keys(image)).toEqual(IMAGE_KEYS);
        // 视觉路径/人工审核才能定的四个字段，纯几何阶段恒为 null。
        expect(image.roleHint).toBeNull();
        expect(image.optionKey).toBeNull();
        expect(image.kind).toBeNull();
        expect(image.label).toBeNull();
      }
    }

    // 顶层没有 contentKind（跨路径判定，08b 明确不该由单条路径填），与 run-path-a.ts 一致。
    expect("contentKind" in wire).toBe(false);
  });

  it("题干/选项内容逐字来自页面文字层", async () => {
    const { page1, page2 } = await buildFixture();
    const result = buildTextParseResult([page1, page2]);

    const first = result.questions[0];
    expect(first?.stem).toBe("下列说法正确的是");
    expect(first?.options.map((option) => option.key)).toEqual(["A", "B", "C", "D"]);
    expect(first?.options.map((option) => option.content)).toEqual([
      "甲物质",
      "乙物质",
      "丙物质",
      "丁物质",
    ]);
  });
});

describe("图片按坐标归属到题目（含跨页）", () => {
  it("锚点之上的图片被丢弃，锚点之下的归到该题", async () => {
    const { page1, page2 } = await buildFixture();
    const assembled = assembleDocumentText([page1, page2]);
    // 三张图都进了归属池——丢弃是归属阶段的事，不是提取阶段的事。
    expect(assembled.images.map((image) => image.imageId)).toEqual([
      "img_above",
      "img_q1",
      "img_q2",
    ]);

    const result = buildTextParseResult([page1, page2]);
    expect(result.questions[0]?.images.map((image) => image.imageId)).toEqual(["img_q1"]);
    expect(result.questions[1]?.images.map((image) => image.imageId)).toEqual(["img_q2"]);
    // 题 1 锚点之上的 img_above 没有归属，宁可漏归也不错归——不落进任何题目。
    const allOwnedIds = result.questions.flatMap((q) => q.images.map((image) => image.imageId));
    expect(allOwnedIds).not.toContain("img_above");
  });

  it("图片坐标是 0-100 百分比、原点左上，与后端 ParsedImage 的硬约束一致", async () => {
    const { page1, page2 } = await buildFixture();
    const result = buildTextParseResult([page1, page2]);
    const image = result.questions[0]?.images[0];

    expect(image).toBeDefined();
    if (!image) return;
    // img_q1：pt (73,100) 尺寸 197×134 → 左上角百分比。
    expect(image.x).toBeCloseTo((73 / PAGE_WIDTH) * 100, 6);
    expect(image.y).toBeCloseTo(((PAGE_HEIGHT - (100 + 134)) / PAGE_HEIGHT) * 100, 6);
    expect(image.width).toBeCloseTo((197 / PAGE_WIDTH) * 100, 6);
    expect(image.height).toBeCloseTo((134 / PAGE_HEIGHT) * 100, 6);
    for (const value of [image.x, image.y, image.width, image.height]) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(100);
    }
    // 没渲染过（objs 为空）时原像素尺寸为 null，不伪造。
    expect(image.nativeWidth).toBeNull();
    expect(image.nativeHeight).toBeNull();
  });
});
