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
 *
 * 10d §1.1 新增的 `questions[*].spans` 与顶层 `diagnostics` 同样按线上键名钉死（`SPAN_KEYS`/
 * `BBOX_KEYS`/`DIAGNOSTIC_KEYS`），并对照 `@jianti/domain` 直接算出的结果验证上送的就是它。
 * 10e §1.3 的顶层 `looseImages` 与图片 `roleHint` 同理（`LOOSE_IMAGE_KEYS`/`NEIGHBOR_KEYS`）。
 */
import { parseQuestionsDetailed, parseSections } from "@jianti/domain";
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
  "spans",
];

/** 10d §1.1：`questions[*].spans[*]` 与其 `bbox` 的键。 */
const SPAN_KEYS = ["pageNumber", "part", "bbox"];
const BBOX_KEYS = ["x", "y", "width", "height"];

/** 10d §1.1：顶层 `diagnostics[*]` 的键。 */
const DIAGNOSTIC_KEYS = ["kind", "sectionLabel", "number", "pageNumber", "y", "text"];

/** 10d §三：顶层 `materials[*]` 的键。 */
const MATERIAL_KEYS = ["materialKey", "sectionLabel", "content", "pageNumber", "spans", "memberNumbers", "origin"];

/** 10e §1.3：顶层 `looseImages[*]` 的键，以及其中 `before`/`after` 的键。 */
const LOOSE_IMAGE_KEYS = [
  "imageId",
  "pageNumber",
  "bbox",
  "nativeWidth",
  "nativeHeight",
  "before",
  "after",
  "suggested",
  "reason",
];
const NEIGHBOR_KEYS = ["sectionLabel", "number"];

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

/** 第 1 页两张图：`img_above` 在题 1 锚点之上（应被丢弃），`img_q1` 夹在题 1 的选项行里（题面区，
 * 应归题 1、是题图）。 */
const PAGE1_IMAGES = imageOps([
  { imageId: "img_above", x: 73, y: 800, width: 100, height: 20 },
  { imageId: "img_q1", x: 73, y: 758, width: 197, height: 12 },
]);

/** 第 2 页两张图（10e 图片分区）：`img_q2_answer` 夹在「正确答案:B」与解析之间（答案区、下面还有解析 →
 * 归题 2、`roleHint = "answer"`）；`img_gap` 在题 2 解析最后一行之下（答案区之后的空档 → 不归任何题，
 * 进顶层 `looseImages`）。 */
const PAGE2_IMAGES = imageOps([
  { imageId: "img_q2_answer", x: 86, y: 731, width: 71, height: 6 },
  { imageId: "img_gap", x: 86, y: 300, width: 71, height: 46 },
]);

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

describe("整卷剔除重复的页眉页脚（10d）", () => {
  it("每页同一高度的「N/3」页码被剔掉，边距里只出现一次的正文（选项行）保留", async () => {
    const pages = await Promise.all(
      [1, 2, 3].map((n) =>
        buildPageArtifacts({
          page: fakePage(
            [
              textItem(`${n}.第${n}题题干`, 50, 780),
              // 第 2 页页首的选项行落在顶部 5% 边距里（旧规则会把这种短行当页眉扔掉）。
              ...(n === 2 ? [textItem("B.dog", 50, 805)] : []),
              textItem(`${n}/3`, 290, 75),
            ],
            imageOps([]),
          ),
          pageNumber: n,
        }),
      ),
    );
    const assembled = assembleDocumentText(pages);
    expect(assembled.removedFurniture.map((line) => line.text)).toEqual(["1/3", "2/3", "3/3"]);
    expect(assembled.fullText).not.toMatch(/\d\/3/);
    expect(assembled.fullText).toContain("B.dog");
    // 逐页上送的 textLayer 在渲染时就发出去了，仍保留页码（整卷那一步才看得出它在每页重复）。
    expect(pages[0]?.textLayer.text).toContain("1/3");
  });
});

describe("textParseResult 的字段名与取值", () => {
  it("顶层只有 source/sections/questions/diagnostics/materials/looseImages，且 source 恒为 text", async () => {
    const { page1, page2 } = await buildFixture();
    const result = buildTextParseResult([page1, page2]);

    expect(Object.keys(result)).toEqual(["source", "sections", "questions", "diagnostics", "materials", "looseImages"]);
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
        // 10e：roleHint 只区分答案图（"answer"）与题图（null）；其余三个是视觉路径/人工审核才能定的字段，
        // 纯几何阶段恒为 null。
        expect([null, "answer"]).toContain(image.roleHint);
        expect(image.optionKey).toBeNull();
        expect(image.kind).toBeNull();
        expect(image.label).toBeNull();
      }
      expect(question.spans.length).toBeGreaterThan(0);
      for (const span of question.spans) {
        expect(Object.keys(span)).toEqual(SPAN_KEYS);
        expect(Object.keys(span.bbox)).toEqual(BBOX_KEYS);
      }
    }
    expect(wire.diagnostics).toEqual([]);
    expect(wire.materials).toEqual([]);
    expect(wire.looseImages.length).toBeGreaterThan(0);
    for (const loose of wire.looseImages) {
      expect(Object.keys(loose)).toEqual(LOOSE_IMAGE_KEYS);
      expect(Object.keys(loose.bbox)).toEqual(BBOX_KEYS);
      for (const neighbor of [loose.before, loose.after]) {
        if (neighbor) expect(Object.keys(neighbor)).toEqual(NEIGHBOR_KEYS);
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

describe("图片按坐标归属到题目（10e 图片分区，含跨页）", () => {
  it("锚点之上的丢弃；题面区的归本题（题图）；答案区里的归本题（答案图）；答案区之后的进 looseImages", async () => {
    const { page1, page2 } = await buildFixture();
    const assembled = assembleDocumentText([page1, page2]);
    // 四张图都进了归属池——丢弃 / 分区是归属阶段的事，不是提取阶段的事。
    expect(assembled.images.map((image) => image.imageId)).toEqual([
      "img_above",
      "img_q1",
      "img_q2_answer",
      "img_gap",
    ]);

    const result = buildTextParseResult([page1, page2]);
    expect(result.questions.map((q) => q.images.map((image) => [image.imageId, image.roleHint]))).toEqual([
      [["img_q1", null]],
      [["img_q2_answer", "answer"]],
    ]);
    expect(result.looseImages.map((loose) => loose.imageId)).toEqual(["img_gap"]);
    // 题 1 锚点之上的 img_above 没有归属，宁可漏归也不错归——不落进任何题目，也不算空档。
    const allIds = [
      ...result.questions.flatMap((q) => q.images.map((image) => image.imageId)),
      ...result.looseImages.map((loose) => loose.imageId),
    ];
    expect(allIds).not.toContain("img_above");
  });

  it("looseImages 按线上格式上送：bbox 为 0-100 百分比，before 是上一题、卷末 after 为 null，不带提示词时不给建议", async () => {
    const { page1, page2 } = await buildFixture();
    const wire = JSON.parse(JSON.stringify(buildTextParseResult([page1, page2]))) as TextParseResult;
    expect(wire.looseImages).toEqual([
      {
        imageId: "img_gap",
        pageNumber: 2,
        bbox: {
          x: expect.closeTo((86 / PAGE_WIDTH) * 100, 6) as number,
          y: expect.closeTo(((PAGE_HEIGHT - (300 + 46)) / PAGE_HEIGHT) * 100, 6) as number,
          width: expect.closeTo((71 / PAGE_WIDTH) * 100, 6) as number,
          height: expect.closeTo((46 / PAGE_HEIGHT) * 100, 6) as number,
        },
        nativeWidth: null,
        nativeHeight: null,
        before: { sectionLabel: "default", number: "2" },
        after: null,
        suggested: null,
        reason: "after_answer",
      },
    ]);
  });

  it("图片坐标是 0-100 百分比、原点左上，与后端 ParsedImage 的硬约束一致", async () => {
    const { page1, page2 } = await buildFixture();
    const result = buildTextParseResult([page1, page2]);
    const image = result.questions[0]?.images[0];

    expect(image).toBeDefined();
    if (!image) return;
    // img_q1：pt (73,758) 尺寸 197×12 → 左上角百分比。
    expect(image.x).toBeCloseTo((73 / PAGE_WIDTH) * 100, 6);
    expect(image.y).toBeCloseTo(((PAGE_HEIGHT - (758 + 12)) / PAGE_HEIGHT) * 100, 6);
    expect(image.width).toBeCloseTo((197 / PAGE_WIDTH) * 100, 6);
    expect(image.height).toBeCloseTo((12 / PAGE_HEIGHT) * 100, 6);
    for (const value of [image.x, image.y, image.width, image.height]) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(100);
    }
    // 没渲染过（objs 为空）时原像素尺寸为 null，不伪造。
    expect(image.nativeWidth).toBeNull();
    expect(image.nativeHeight).toBeNull();
  });
});

describe("10d §1.1：逐题 spans 与顶层 diagnostics", () => {
  /** pt（原点左下）→ 百分比（原点左上），与 `@jianti/domain` 的 coords.ts 同一公式。 */
  const pctY = (yPt: number) => ((PAGE_HEIGHT - yPt) / PAGE_HEIGHT) * 100;
  const pctX = (xPt: number) => (xPt / PAGE_WIDTH) * 100;

  it("每题按页拆成题面 / 答案区两段，框从首行行顶到末行行底", async () => {
    const { page1, page2 } = await buildFixture();
    const result = buildTextParseResult([page1, page2]);

    expect(result.questions.map((q) => q.spans.map((s) => [s.pageNumber, s.part]))).toEqual([
      [
        [1, "question"],
        [1, "answer"],
      ],
      [
        [2, "question"],
        [2, "answer"],
      ],
    ]);

    // 题 1 题面：锚点行（y=780）+ 选项行（y=760），字号 12；行顶 = 基线 + 0.86×12，行底 = 基线 - 0.2×12，
    // 再各留 0.6（y）/ 0.8（x）。x 取两行的并集：起点 50pt，选项行更宽（20 字 × 12pt）。
    const stem = result.questions[0]?.spans[0]?.bbox;
    expect(stem?.y).toBeCloseTo(pctY(780 + 12 * 0.86) - 0.6, 2);
    expect((stem?.y ?? 0) + (stem?.height ?? 0)).toBeCloseTo(pctY(760 - 12 * 0.2) + 0.6, 2);
    expect(stem?.x).toBeCloseTo(pctX(50) - 0.8, 2);
    expect((stem?.x ?? 0) + (stem?.width ?? 0)).toBeCloseTo(pctX(50 + 20 * 12) + 0.8, 2);
  });

  it("上送的 spans 与 @jianti/domain 直接解析出的逐项相同（装配没有丢字段、没有错位）", async () => {
    const { page1, page2 } = await buildFixture();
    const assembled = assembleDocumentText([page1, page2]);
    const direct = parseQuestionsDetailed(
      assembled.fullText,
      parseSections(assembled.fullText),
      assembled.pageBreaks,
      assembled.lineSpans,
    );

    const result = buildTextParseResult([page1, page2]);
    expect(result.questions.map((q) => q.spans)).toEqual(direct.questions.map((q) => q.spans));
    // assembleDocumentText 把 10d 的行顶/行底/栏边界带进了 lineSpans。
    const first = assembled.lineSpans[0];
    expect(first?.yTop).toBeCloseTo(pctY(780 + 12 * 0.86));
    expect(first?.yBottom).toBeCloseTo(pctY(780 - 12 * 0.2));
    expect([first?.columnXStart, first?.columnXEnd]).toEqual([0, 100]);
  });

  it("疑似漏识别题号与疑似吞题都进顶层 diagnostics，键名与取值符合线上格式", async () => {
    const page = await buildPageArtifacts({
      page: fakePage(
        [
          textItem("1.下列说法正确的是", 50, 780),
          textItem("1.5千克的物体受力分析", 50, 760), // 形似题号、被锚点规则拒掉，且在题面里
          textItem("正确答案:A", 50, 740),
          textItem("2.1.被吞掉的题", 50, 720), // 在答案区里，不报 unrecognized
          textItem("正确答案:B", 50, 700), // 同一题块第 2 个答案标签 → swallowed
        ],
        imageOps([]),
      ),
      pageNumber: 1,
    });
    const wire = JSON.parse(JSON.stringify(buildTextParseResult([page]))) as TextParseResult;

    for (const diagnostic of wire.diagnostics) {
      expect(Object.keys(diagnostic)).toEqual(DIAGNOSTIC_KEYS);
    }
    expect(wire.diagnostics).toEqual([
      {
        kind: "unrecognized_anchor",
        sectionLabel: "default",
        number: "1",
        pageNumber: 1,
        y: expect.closeTo(pctY(760 + 12 * 0.86), 2) as number,
        text: "1.5千克的物体受力分析",
      },
      {
        kind: "swallowed_question",
        sectionLabel: "default",
        number: "1",
        pageNumber: 1,
        y: expect.closeTo(pctY(700 + 12 * 0.86), 2) as number,
        text: "正确答案:B",
      },
    ]);
  });
});

describe("10d §三：顶层 materials", () => {
  it("显式说明的材料：键名、成员、正文（不含说明行）、框都按线上格式上送；材料里的图片不归上一题", async () => {
    const page = await buildPageArtifacts({
      page: fakePage(
        [
          textItem("21.第二十一题", 50, 780),
          textItem("A.甲物质B.乙物质", 50, 760),
          textItem("Read the following passage and choose the best answer to Question 22-23.", 50, 700),
          textItem("In the town of Stellenbosch, people use ducks.", 50, 680),
          textItem("22.Why do people use ducks?", 50, 400),
          textItem("A.To eat B.To play", 50, 380),
          textItem("23.Which is true?", 50, 300),
          textItem("A.Yes B.No", 50, 280),
        ],
        // 一张图落在说明与第 22 题之间：归材料，第 21 题的 images 里不能有它。
        imageOps([{ imageId: "passage_photo", x: 60, y: 500, width: 200, height: 120 }]),
      ),
      pageNumber: 1,
    });
    const wire = JSON.parse(JSON.stringify(buildTextParseResult([page]))) as TextParseResult;

    expect(wire.materials).toHaveLength(1);
    const [material] = wire.materials;
    expect(Object.keys(material ?? {})).toEqual(MATERIAL_KEYS);
    expect(material).toMatchObject({
      sectionLabel: "default",
      content: "In the town of Stellenbosch, people use ducks.",
      pageNumber: 1,
      memberNumbers: ["22", "23"],
      origin: "instruction",
    });
    expect(material?.materialKey).toMatch(/^s\d+-m1$/);
    for (const span of material?.spans ?? []) {
      expect(Object.keys(span)).toEqual(SPAN_KEYS);
      expect(span.part).toBe("question");
    }
    // 材料框从说明行盖到第 22 题之前，图片在里面。
    const box = material?.spans[0]?.bbox;
    const photoTop = ((PAGE_HEIGHT - (500 + 120)) / PAGE_HEIGHT) * 100;
    const photoBottom = ((PAGE_HEIGHT - 500) / PAGE_HEIGHT) * 100;
    expect(box?.y).toBeLessThan(photoTop);
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeGreaterThan(photoBottom);
    expect(wire.questions.flatMap((q) => q.images.map((image) => image.imageId))).toEqual([]);
    expect(wire.looseImages).toEqual([]);
    // 第 21 题的选项不再带着说明与短文。
    expect(wire.questions[0]?.options.map((o) => o.content)).toEqual(["甲物质", "乙物质"]);
  });
});
