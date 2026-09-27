import { describe, expect, it } from "vitest";
import { associateImagesToOwners, associateImagesToQuestions, type PositionedImage } from "./associateImages";
import { parseQuestions, type LineSpan } from "./parseQuestions";
import { parseSections } from "./parseSections";

function image(pageNumber: number, y: number, imageId = `img-${pageNumber}-${y}`): PositionedImage & {
  imageId: string;
} {
  return { imageId, pageNumber, box: { x: 10, y, width: 20, height: 10 } };
}

/** 给一段单页文本构造对应的 LineSpan[]——与 parseQuestions.test.ts 的约定一致：
 * y 从 100 开始递减，模拟"从页面顶部往下读，y 百分比递增"（这里为了好算故意用
 * 简单的整数间隔，不代表真实换算结果）。 */
function lineSpansFor(text: string, pageNumber = 1): LineSpan[] {
  const lines = text.split("\n");
  const spans: LineSpan[] = [];
  let offset = 0;
  let y = 10;
  for (const line of lines) {
    spans.push({ pageNumber, startOffset: offset, endOffset: offset + line.length, y, xStart: 0, xEnd: 100 });
    offset += line.length + 1;
    y += 5;
  }
  return spans;
}

describe("associateImagesToQuestions", () => {
  it("图片落在某道题的跨度内——归属这道题", () => {
    const text = ["1.第一题", "A.选项A", "2.第二题", "A.选项A"].join("\n");
    const questions = parseQuestions(text, parseSections(text), undefined, lineSpansFor(text));
    const q1 = questions[0];
    if (!q1?.span) throw new Error("测试前置条件：第一题应该有 span");
    // 第一题的 span.yStart 是它自己题号锚点那一行的 y——落在这个 y 上的图片应该归它。
    const img = image(1, q1.span.yStart);
    const associations = associateImagesToQuestions([img], questions);
    expect(associations[0]?.images).toEqual([img]);
    expect(associations[1]?.images).toEqual([]);
  });

  it("图片落在两道题之间的间隙——归属间隙前面那道题（08b 文档 §4.5：跨页归开始的那道题，" +
    "同一页内同理归前一个锚点开启的题）", () => {
    const text = ["1.第一题", "A.选项A", "2.第二题", "A.选项A"].join("\n");
    const questions = parseQuestions(text, parseSections(text), undefined, lineSpansFor(text));
    const q1 = questions[0];
    const q2 = questions[1];
    if (!q1?.span || !q2?.span) throw new Error("测试前置条件：两道题都应该有 span");
    // 严格落在 q1 起点之后、q2 起点之前的位置——应该归 q1。
    const midY = (q1.span.yStart + q2.span.yStart) / 2;
    const img = image(1, midY);
    const associations = associateImagesToQuestions([img], questions);
    expect(associations[0]?.images).toEqual([img]);
    expect(associations[1]?.images).toEqual([]);
  });

  it("图片落在第一道题的起点之前——分不到任何题目（宁可漏归，不能错归）", () => {
    const text = "1.第一题\nA.选项A";
    const questions = parseQuestions(text, parseSections(text), undefined, lineSpansFor(text));
    const q1 = questions[0];
    if (!q1?.span) throw new Error("测试前置条件：第一题应该有 span");
    const img = image(1, q1.span.yStart - 5);
    const associations = associateImagesToQuestions([img], questions);
    expect(associations[0]?.images).toEqual([]);
  });

  it("题目没有 span（未提供 lineSpans）时，永远分不到图片", () => {
    const text = "1.第一题\nA.选项A";
    const questions = parseQuestions(text, parseSections(text)); // 不传 lineSpans
    const img = image(1, 50);
    const associations = associateImagesToQuestions([img], questions);
    expect(associations[0]?.images).toEqual([]);
    expect(associations[0]?.question.span).toBeNull();
  });

  it("跨页时，图片按自己的页码匹配——归属「开始那道题」仍然成立", () => {
    const page1Text = "1.这道题的题干";
    const page2Text = "续接的题干内容\nA.选项A";
    const fullText = [page1Text, page2Text].join("\n");
    const pageBreaks = [
      { pageNumber: 1, startOffset: 0 },
      { pageNumber: 2, startOffset: page1Text.length + 1 },
    ];
    const lineSpans = [
      ...lineSpansFor(page1Text, 1),
      ...lineSpansFor(page2Text, 2).map((s) => ({
        ...s,
        startOffset: s.startOffset + page1Text.length + 1,
        endOffset: s.endOffset + page1Text.length + 1,
      })),
    ];
    const questions = parseQuestions(fullText, parseSections(fullText), pageBreaks, lineSpans);
    const q1 = questions[0];
    if (!q1?.span) throw new Error("测试前置条件：题目应该有 span");
    // 图片在第 2 页——这道题的 span 跨两页（pageNumberStart=1, pageNumberEnd=2），
    // 图片落在第 2 页的位置理应仍然归它（这道题是全文唯一一道题）。
    const img = image(2, q1.span.yEnd);
    const associations = associateImagesToQuestions([img], questions);
    expect(associations[0]?.images).toEqual([img]);
  });

  it("返回值与 questions 一一对应、保持原有顺序，即使某些题目一张图都没分到", () => {
    const text = ["1.第一题", "A.选项A", "2.第二题", "A.选项A", "3.第三题", "A.选项A"].join("\n");
    const questions = parseQuestions(text, parseSections(text), undefined, lineSpansFor(text));
    const associations = associateImagesToQuestions([], questions);
    expect(associations).toHaveLength(3);
    expect(associations.map((a) => a.question.number)).toEqual(["1", "2", "3"]);
    expect(associations.every((a) => a.images.length === 0)).toBe(true);
  });

  it("多张图片各自独立归属，不会因为同一道题已经分到过一张图就跳过它", () => {
    const text = "1.第一题\nA.选项A";
    const questions = parseQuestions(text, parseSections(text), undefined, lineSpansFor(text));
    const q1 = questions[0];
    if (!q1?.span) throw new Error("测试前置条件：第一题应该有 span");
    const imgA = image(1, q1.span.yStart, "A");
    const imgB = image(1, q1.span.yStart + 1, "B");
    const associations = associateImagesToQuestions([imgA, imgB], questions);
    expect(associations[0]?.images.map((i) => i.imageId)).toEqual(["A", "B"]);
  });
});

describe("associateImagesToOwners——10d：材料也是图片的主人", () => {
  it("落在材料范围里的图片归材料，不再归上一题；材料之后的归下一题", () => {
    const starts = [
      { pageNumber: 5, y: 10 }, // 第 10 题
      { pageNumber: 5, y: 40 }, // 材料（泰国节日表格那一段说明）
      { pageNumber: 5, y: 70 }, // 第 11 题
    ];
    const owned = associateImagesToOwners([image(5, 20, "q10"), image(5, 45, "table"), image(5, 75, "q11")], starts);
    expect(owned.map((images) => images.map((i) => i.imageId))).toEqual([["q10"], ["table"], ["q11"]]);
  });

  it("没有起点（null）的主人分不到图片，也不打断其余主人的顺序", () => {
    const owned = associateImagesToOwners([image(1, 50, "a")], [{ pageNumber: 1, y: 10 }, null, { pageNumber: 2, y: 5 }]);
    expect(owned.map((images) => images.map((i) => i.imageId))).toEqual([["a"], [], []]);
  });
});
