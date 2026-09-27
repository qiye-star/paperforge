import { describe, expect, it } from "vitest";
import type { PositionedImage } from "./associateImages";
import type { LineSpan, PageBreak } from "./parseQuestions";
import { parseTextLayerDocument } from "./textLayerDocument";

interface Row {
  text: string;
  top: number;
  font?: "q" | "a";
  x?: number;
}

/** 单页文档：行高 1.61（题面）/ 1.32（答案区），与 parseQuestions.test.ts 的 materials 夹具同一约定。 */
function doc(rows: readonly Row[]): { fullText: string; pageBreaks: PageBreak[]; lineSpans: LineSpan[] } {
  const lineSpans: LineSpan[] = [];
  let offset = 0;
  for (const row of rows) {
    const lh = row.font === "a" ? 1.32 : 1.61;
    lineSpans.push({
      pageNumber: 1,
      startOffset: offset,
      endOffset: offset + row.text.length,
      y: row.top + lh * 0.8,
      yTop: row.top,
      yBottom: row.top + lh,
      xStart: row.x ?? (row.font === "a" ? 10.4 : 8.7),
      xEnd: 60,
    });
    offset += row.text.length + 1;
  }
  return { fullText: rows.map((row) => row.text).join("\n"), pageBreaks: [{ pageNumber: 1, startOffset: 0 }], lineSpans };
}

const image = (id: string, y: number, height: number, x = 8, width = 80): PositionedImage & { id: string } => ({
  id,
  pageNumber: 1,
  box: { x, y, width, height },
});

describe("parseTextLayerDocument——整卷流水线（题目 + 材料 + 图片归属 + 框并图）", () => {
  const rows: Row[] = [
    { text: "1. Which of the following places is the safest for us to swim? ( )", top: 15 },
    { text: "分值0.5分", top: 17.2 },
    { text: "正确答案:", top: 30, font: "a" },
    { text: "D", top: 32.5, font: "a" },
    { text: "答案解析：", top: 35, font: "a" },
    { text: "游泳池是游泳最安全的游泳地方。故此题选D。", top: 37.5, font: "a" },
    { text: "Read the following passage and choose the best answer to Question 2.", top: 45 },
    { text: "2.Why do people in the town use ducks? ( )", top: 80 },
    { text: "A.To eat B.To play", top: 82.2 },
  ];

  it("图片选项排在题干文字下方：题面框延伸到本题答案区之前，盖住图片（2023答案 第 1 题的版式）", () => {
    const { fullText, pageBreaks, lineSpans } = doc(rows);
    const options = image("options", 20, 9);
    const result = parseTextLayerDocument({ fullText, pageBreaks, lineSpans, images: [options] });
    const q1 = result.questions[0];
    expect(q1?.images.map((i) => i.id)).toEqual(["options"]);
    const stem = q1?.question.spans.find((s) => s.part === "question");
    expect(stem?.bbox.y).toBeLessThanOrEqual(options.box.y);
    expect((stem?.bbox.y ?? 0) + (stem?.bbox.height ?? 0)).toBeGreaterThanOrEqual(options.box.y + options.box.height);
    // x 同样并上图片（图片比文字宽）。
    expect(stem?.bbox.x).toBeLessThanOrEqual(options.box.x);
    expect((stem?.bbox.x ?? 0) + (stem?.bbox.width ?? 0)).toBeGreaterThanOrEqual(options.box.x + options.box.width);
  });

  it("材料范围里的图片归材料、不归上一题，材料框并上它；答案区里（下面还有解析）的配图归本题、标成答案图，不进题面框", () => {
    // 在「故此题选D」之后再加一行解析：配图夹在两行解析之间，下面还有本题的解析文字 → 答案区。
    const withTrailingAnalysis: Row[] = [...rows.slice(0, 6), { text: "所以答案为D。", top: 43, font: "a" }, ...rows.slice(6)];
    const { fullText, pageBreaks, lineSpans } = doc(withTrailingAnalysis);
    const figure = image("analysisFigure", 39.3, 3);
    const passage = image("passage", 48, 30);
    const result = parseTextLayerDocument({ fullText, pageBreaks, lineSpans, images: [figure, passage] });

    expect(result.materials.map((m) => [m.origin, m.memberNumbers])).toEqual([["instruction", ["2"]]]);
    expect(result.questions.map((q) => q.images.map((i) => i.id))).toEqual([["analysisFigure"], []]);
    expect(result.questions.map((q) => q.zones)).toEqual([["answer"], []]);
    expect(result.looseImages).toEqual([]);
    const materialBox = result.materials[0]?.spans[0]?.bbox;
    expect((materialBox?.y ?? 0) + (materialBox?.height ?? 0)).toBeGreaterThanOrEqual(78);
    // 第 1 题的题面框只到答案区之前，答案区里的配图不把它撑大。
    const stem = result.questions[0]?.question.spans.find((s) => s.part === "question");
    expect((stem?.bbox.y ?? 0) + (stem?.bbox.height ?? 0)).toBeLessThan(30);
  });

  it("10e：答案区最后一行之后、下一个块之前的图不归任何题，进 looseImages，哪个框都不并它", () => {
    const { fullText, pageBreaks, lineSpans } = doc(rows);
    // 「故此题选D」（行底 38.82）之后、材料说明（行顶 45）之前。
    const figure = image("gapFigure", 39.5, 3);
    const result = parseTextLayerDocument({ fullText, pageBreaks, lineSpans, images: [figure] });

    expect(result.questions.map((q) => q.images)).toEqual([[], []]);
    expect(result.looseImages).toEqual([
      {
        image: figure,
        before: { sectionLabel: "default", number: "1" },
        after: { sectionLabel: "default", number: "2" },
        suggested: null,
        reason: "after_answer",
      },
    ]);
    const boxes = [...(result.questions[0]?.question.spans ?? []), ...(result.materials[0]?.spans ?? [])];
    for (const { bbox } of boxes) {
      const covers = bbox.y < figure.box.y + figure.box.height / 2 && figure.box.y + figure.box.height / 2 < bbox.y + bbox.height;
      expect(covers).toBe(false);
    }
  });

  it("相邻两块的框只在留白里互相咬进去一点（≤ 1%）", () => {
    const { fullText, pageBreaks, lineSpans } = doc(rows);
    const result = parseTextLayerDocument({ fullText, pageBreaks, lineSpans, images: [image("options", 20, 9)] });
    const boxes = [
      ...(result.questions[0]?.question.spans ?? []),
      ...(result.materials[0]?.spans ?? []),
      ...(result.questions[1]?.question.spans ?? []),
    ].map((s) => s.bbox);
    for (let i = 1; i < boxes.length; i++) {
      const prev = boxes[i - 1];
      const cur = boxes[i];
      if (!prev || !cur) continue;
      expect(prev.y + prev.height - cur.y).toBeLessThanOrEqual(1);
    }
  });
});

describe("parseTextLayerDocument——10e 空档图（looseImages）", () => {
  it("下一题题干带引用提示词：suggested = after；上一题的框不并它", () => {
    const { fullText, pageBreaks, lineSpans } = doc([
      { text: "1.下列加点字读音正确的一项是( )分值2分", top: 10 },
      { text: "正确答案:", top: 13, font: "a" },
      { text: "答案解析：选D", top: 15, font: "a" },
      { text: "2.文段的主要内容概括最准确的一项是( )", top: 60 },
      { text: "A.甲B.乙", top: 62.2 },
    ]);
    const passage = image("passage", 30, 25);
    const result = parseTextLayerDocument({ fullText, pageBreaks, lineSpans, images: [passage] });
    expect(result.looseImages.map((l) => [l.image.id, l.before?.number, l.after?.number, l.suggested, l.reason])).toEqual([
      ["passage", "1", "2", "after", "after_answer"],
    ]);
    expect(result.questions.flatMap((q) => q.images)).toEqual([]);
  });

  it("没有答案区的题（纯试卷）：下一题不带提示词的照旧归上一题；带提示词的进空档，上一题的题面框收回到图之前", () => {
    const paper = (nextStem: string) =>
      doc([
        { text: "1.下列加点字读音正确的一项是( )", top: 10 },
        { text: "A.甲B.乙C.丙D.丁", top: 12.2 },
        { text: `2.${nextStem}( )`, top: 60 },
        { text: "A.甲B.乙", top: 62.2 },
      ]);
    const figure = image("figure", 30, 25);

    const plain = paper("下列词语书写全部正确的一项是");
    const kept = parseTextLayerDocument({ ...plain, images: [figure] });
    expect(kept.questions.map((q) => q.images.map((i) => i.id))).toEqual([["figure"], []]);
    expect(kept.questions[0]?.zones).toEqual(["question"]);
    expect(kept.looseImages).toEqual([]);

    const cued = paper("以下说法正确的是");
    const loose = parseTextLayerDocument({ ...cued, images: [figure] });
    expect(loose.questions.flatMap((q) => q.images)).toEqual([]);
    expect(loose.looseImages.map((l) => [l.before?.number, l.after?.number, l.suggested, l.reason])).toEqual([
      ["1", "2", "after", "cued_next_stem"],
    ]);
    // 同页延伸只看文字，第 1 题的题面框原本会一路盖到第 2 题之前（盖住这张图）；现在停在图的上沿之前。
    const stem = loose.questions[0]?.question.spans.find((s) => s.part === "question");
    expect((stem?.bbox.y ?? 0) + (stem?.bbox.height ?? 0)).toBeLessThanOrEqual(figure.box.y);
    expect((stem?.bbox.y ?? 0) + (stem?.bbox.height ?? 0)).toBeGreaterThanOrEqual(12.2 + 1.61);
  });

  it("节首（本节第一个题号之前、不在材料里）的图进空档，before 为 null；非题目节里的图丢弃", () => {
    const { fullText, pageBreaks, lineSpans } = doc([
      { text: "【考情汇总】", top: 5 },
      { text: "今年的题目难度适中。", top: 7.5 },
      { text: "【数学部分】", top: 30 },
      { text: "1.如图，长方形的周长是多少？( )", top: 60 },
      { text: "A.10B.12", top: 62.2 },
    ]);
    const chart = image("chart", 10, 15);
    const leading = image("leading", 35, 20);
    const result = parseTextLayerDocument({ fullText, pageBreaks, lineSpans, images: [chart, leading] });
    expect(result.sections.map((s) => [s.label, s.isQuestionSection])).toEqual([
      ["考情汇总", false],
      ["数学部分", true],
    ]);
    expect(result.questions.flatMap((q) => q.images)).toEqual([]);
    expect(result.looseImages.map((l) => [l.image.id, l.before, l.after?.number, l.suggested, l.reason])).toEqual([
      ["leading", null, "1", "after", "section_leading"],
    ]);
  });
});
