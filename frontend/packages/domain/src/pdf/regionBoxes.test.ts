import { describe, expect, it } from "vitest";
import type { QuestionPartSpan } from "./parseQuestions";
import { extendToNextBlocks, fitSpansToImages, retreatAboveImages, type BlockPart } from "./regionBoxes";

function box(y: number, bottom: number, x = 10, right = 60) {
  return { x, y, width: right - x, height: bottom - y };
}
const bottomOf = (b: { y: number; height: number }) => b.y + b.height;

describe("extendToNextBlocks——题面 / 材料段延伸到同页下一个块之前 0.4", () => {
  it("同页下一个块存在：下沿延到它的行顶 - 0.4；不延伸的段（答案区）保持原样", () => {
    const parts: BlockPart[] = [
      { pageNumber: 1, bbox: box(10, 15), textTop: 10.6, extend: true },
      { pageNumber: 1, bbox: box(30, 35), textTop: 30.6, extend: false },
      { pageNumber: 1, bbox: box(40, 45), textTop: 40.6, extend: true },
    ];
    extendToNextBlocks(parts);
    expect(bottomOf(parts[0]!.bbox)).toBeCloseTo(30.2);
    expect(bottomOf(parts[1]!.bbox)).toBeCloseTo(35);
    // 本页最后一块：没有下一个块可延伸。
    expect(bottomOf(parts[2]!.bbox)).toBeCloseTo(45);
  });

  it("下一个块在别的页、或行顶比本段下沿还高（两栏页右栏）时不延伸", () => {
    const parts: BlockPart[] = [
      { pageNumber: 1, bbox: box(80, 90), textTop: 80.6, extend: true },
      { pageNumber: 2, bbox: box(5, 9), textTop: 5.6, extend: true },
      { pageNumber: 2, bbox: box(50, 60), textTop: 50.6, extend: true },
      { pageNumber: 2, bbox: box(5, 8, 55, 95), textTop: 5.6, extend: true },
    ];
    extendToNextBlocks(parts);
    expect(bottomOf(parts[0]!.bbox)).toBeCloseTo(90);
    expect(bottomOf(parts[2]!.bbox)).toBeCloseTo(60);
  });
});

describe("fitSpansToImages——本页最后一块并上已归属的题面区图片", () => {
  const question = (pageNumber: number, b: ReturnType<typeof box>): QuestionPartSpan => ({
    pageNumber,
    part: "question",
    bbox: b,
  });
  const answer = (pageNumber: number, b: ReturnType<typeof box>): QuestionPartSpan => ({
    pageNumber,
    part: "answer",
    bbox: b,
  });

  it("文字下方的图片选项：下沿与 x 都并上图片（各留 0.6 / 0.8）", () => {
    const [spans] = fitSpansToImages([
      {
        spans: [question(1, box(10, 15))],
        images: [{ pageNumber: 1, box: { x: 5, y: 20, width: 80, height: 10 } }],
      },
    ]);
    expect(spans?.[0]?.bbox.x).toBeCloseTo(4.2);
    expect(bottomOf(spans![0]!.bbox)).toBeCloseTo(30.6);
    expect((spans?.[0]?.bbox.x ?? 0) + (spans?.[0]?.bbox.width ?? 0)).toBeCloseTo(85.8);
  });

  it("并图不越过同页下一个框（下一题的行顶 - 0.4）", () => {
    const [first] = fitSpansToImages([
      { spans: [question(1, box(10, 15))], images: [{ pageNumber: 1, box: { x: 10, y: 20, width: 20, height: 30 } }] },
      { spans: [question(1, box(40, 45))], images: [] },
    ]);
    expect(bottomOf(first![0]!.bbox)).toBeCloseTo(40.6 - 0.4);
  });

  it("答案区的图片（解析配图、版面广告）不进题面框", () => {
    const [spans] = fitSpansToImages([
      {
        spans: [question(1, box(10, 15)), answer(1, box(20, 25))],
        images: [{ pageNumber: 1, box: { x: 10, y: 30, width: 20, height: 10 } }],
      },
    ]);
    expect(spans?.map((s) => [s.part, bottomOf(s.bbox)])).toEqual([
      ["question", 15],
      ["answer", 25],
    ]);
  });

  it("某页只有图片、没有题面文字（图片选项整页跨过去）：用图片补一个题面框，排在答案区之前", () => {
    const [spans] = fitSpansToImages([
      {
        spans: [question(4, box(80, 90)), answer(5, box(20, 30))],
        images: [{ pageNumber: 5, box: { x: 10, y: 3, width: 40, height: 12 } }],
      },
    ]);
    expect(spans?.map((s) => [s.pageNumber, s.part])).toEqual([
      [4, "question"],
      [5, "question"],
      [5, "answer"],
    ]);
    expect(spans?.[1]?.bbox.y).toBeCloseTo(2.4);
    expect(bottomOf(spans![1]!.bbox)).toBeCloseTo(15.6);
  });

  it("续页上排在文字上方的图片：上沿并上去，但不越过同页上一个框", () => {
    const [prev, cur] = fitSpansToImages([
      { spans: [answer(2, box(2, 6))], images: [] },
      {
        spans: [question(2, box(30, 35))],
        images: [{ pageNumber: 2, box: { x: 10, y: 4, width: 20, height: 20 } }],
      },
    ]);
    expect(bottomOf(prev![0]!.bbox)).toBeCloseTo(6);
    expect(cur?.[0]?.bbox.y).toBeCloseTo(6.4);
    expect(bottomOf(cur![0]!.bbox)).toBeCloseTo(35);
  });
});

describe("retreatAboveImages——10e：题面框不盖住空档里的图", () => {
  const span = (part: "question" | "answer", b: ReturnType<typeof box>, pageNumber = 1): QuestionPartSpan => ({
    pageNumber,
    part,
    bbox: b,
  });
  const loose = (y: number, height: number, pageNumber = 1, x = 10, width = 60) => ({
    pageNumber,
    box: { x, y, width, height },
  });

  it("延伸到下一题之前、盖住空档图的题面框：下沿收回到图上沿 - 0.4，但不缩进本题的文字", () => {
    const [stem] = retreatAboveImages([span("question", box(10, 59.6))], () => 15, [loose(30, 20)]);
    expect(bottomOf(stem!.bbox)).toBeCloseTo(29.6);
    // 图的上沿压着本题最后一行（keepBottom 更低）：只收到 keepBottom。
    const [tight] = retreatAboveImages([span("question", box(10, 59.6))], () => 31, [loose(30, 20)]);
    expect(bottomOf(tight!.bbox)).toBeCloseTo(31);
  });

  it("答案区框、别的页、x 不相交、图的上沿不在框里时都不动", () => {
    const spans = [span("question", box(10, 59.6)), span("answer", box(60, 90))];
    const unchanged = retreatAboveImages(spans, () => 15, [
      loose(70, 10), // 答案区框里
      loose(30, 20, 2), // 别的页
      loose(30, 20, 1, 70, 20), // x 不相交（框 10~60）
      loose(5, 20), // 上沿在框顶之上
    ]);
    expect(unchanged).toEqual(spans);
  });
});
