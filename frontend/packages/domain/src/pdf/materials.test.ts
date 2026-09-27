import { describe, expect, it } from "vitest";
import {
  blankMemberNumbers,
  findLayoutMaterialStart,
  inferMaterialMembers,
  isSameParagraph,
  isSubstantialMaterial,
  paragraphStartOf,
  parseInstructionMembers,
  sharesMaterialContent,
} from "./materials";
import type { LineSpan } from "./parseQuestions";

/** 一行的位置：`top` 行顶、`lh` 行高、`x` 左边界（百分比）。偏移量这里用不到，随便给。 */
function line(top: number, lh: number, x: number, pageNumber = 1): LineSpan {
  return { pageNumber, startOffset: 0, endOffset: 0, y: top + lh * 0.8, yTop: top, yBottom: top + lh, xStart: x, xEnd: 90 };
}

/** 2023答案 第 13 页的真实版式（dumplines 实测值）：解析区行高 1.32、左边界 10.4；材料行高 1.61、
 * 左边界 8.7、首行缩进到 12.8，与上一块之间空 4.24。 */
const ANALYSIS_LABEL = line(32.23, 1.32, 10.4);
const ANALYSIS_TEXT = line(34.72, 1.32, 10.4);
const PASSAGE_FIRST = line(40.29, 1.61, 12.8);
const PASSAGE_NEXT = line(42.43, 1.61, 8.7);

describe("parseInstructionMembers——英语卷的显式材料说明", () => {
  it("真实写法（2022/2023答案）：范围、单题、「answer Question」都认", () => {
    expect(parseInstructionMembers("Read the following passage and choose the best answer to Question 25-27.")).toEqual([
      "25",
      "26",
      "27",
    ]);
    expect(parseInstructionMembers("Read the following poster and answer Question 16-20.")).toEqual([
      "16",
      "17",
      "18",
      "19",
      "20",
    ]);
    expect(parseInstructionMembers("m，and choose the best answer to Question 11-15.")).toEqual([
      "11",
      "12",
      "13",
      "14",
      "15",
    ]);
    expect(parseInstructionMembers("Read the following passage and choose the best answer to Question 22.")).toEqual([
      "22",
    ]);
  });

  it("en dash / 波浪号的范围也认；倒序或跨度过大的范围只取起始题号", () => {
    expect(parseInstructionMembers("Read and answer Questions 3–5.")).toEqual(["3", "4", "5"]);
    expect(parseInstructionMembers("Read and answer Question 3~4.")).toEqual(["3", "4"]);
    expect(parseInstructionMembers("Read and answer Question 9-2.")).toEqual(["9"]);
    expect(parseInstructionMembers("Read and answer Question 1-60.")).toEqual(["1"]);
  });

  it("题干里的 question 后面不跟数字、或没有 answer/read 时不算说明", () => {
    expect(parseInstructionMembers("15. What does the question number stand for ? ( )")).toBeNull();
    expect(parseInstructionMembers("Question: Which did Khait and his team find from their research?")).toBeNull();
    expect(parseInstructionMembers("There are 25 questions in Question 1.")).toBeNull();
  });
});

describe("isSubstantialMaterial——between/leading 至少 2 行、60 字", () => {
  it("一行划线句不够；两行够长才算", () => {
    expect(isSubstantialMaterial(["夜大雪眠觉开室命酌酒四望皎然"])).toBe(false);
    expect(isSubstantialMaterial(["短", "也短"])).toBe(false);
    expect(isSubstantialMaterial(["甲".repeat(40), "乙".repeat(20)])).toBe(true);
    expect(isSubstantialMaterial(["甲".repeat(59) + "   ", "", "乙"])).toBe(true);
  });
});

describe("版式信号", () => {
  it("isSameParagraph：同页、同字号、行距小才算同段", () => {
    expect(isSameParagraph(PASSAGE_FIRST, PASSAGE_NEXT)).toBe(true);
    expect(isSameParagraph(ANALYSIS_TEXT, PASSAGE_FIRST)).toBe(false); // 空 4.24、字号不同
    expect(isSameParagraph(ANALYSIS_LABEL, ANALYSIS_TEXT)).toBe(false); // 标签行与内容行之间 1.17 > 0.8×1.32
    expect(isSameParagraph(line(90, 1.61, 8.7, 1), line(3, 1.61, 8.7, 2))).toBe(false); // 跨页
  });

  it("findLayoutMaterialStart：大空白 + 字号变化 → 材料起点（2023答案《小王子》）", () => {
    const spans = [line(18.45, 1.61, 8.7), line(27.15, 1.32, 10.4), ANALYSIS_LABEL, ANALYSIS_TEXT, PASSAGE_FIRST, PASSAGE_NEXT];
    const labels = new Set([1, 2]);
    expect(findLayoutMaterialStart(spans, (i) => labels.has(i), 1)).toBe(4);
  });

  it("跨页时量不出空白，靠首行缩进（2023答案 第 12 页页首「王子猷居山阴…」）", () => {
    const spans = [line(40, 1.32, 10.4, 11), line(88.73, 1.32, 10.4, 11), line(3.66, 1.61, 12.2, 12), line(5.8, 1.61, 8.7, 12)];
    expect(findLayoutMaterialStart(spans, (i) => i === 0, 0)).toBe(2);
  });

  it("解析自己分段（同字号、同左边界）不算材料", () => {
    const spans = [ANALYSIS_LABEL, ANALYSIS_TEXT, line(40, 1.32, 10.4), line(42.2, 1.32, 10.4)];
    expect(findLayoutMaterialStart(spans, (i) => i === 0, 0)).toBe(-1);
  });

  it("字号变了但既没有大空白也没有首行缩进，不算边界", () => {
    const spans = [ANALYSIS_LABEL, ANALYSIS_TEXT, line(36.5, 1.61, 8.7), line(38.6, 1.61, 8.7)];
    expect(findLayoutMaterialStart(spans, (i) => i === 0, 0)).toBe(-1);
  });

  it("paragraphStartOf：说明行往上并进同段的行（2022答案 两行的说明），不越过标签行与 floor", () => {
    const spans = [line(3.7, 1.32, 14.7), line(8.83, 1.61, 12.9), line(10.96, 1.61, 12.9)];
    expect(paragraphStartOf(spans, () => false, 2, 0)).toBe(1);
    expect(paragraphStartOf(spans, () => false, 2, 2)).toBe(2);
    expect(paragraphStartOf(spans, (i) => i === 1, 2, 0)).toBe(2);
    expect(paragraphStartOf([null, null], () => false, 1, 0)).toBe(1);
  });
});

describe("成员推断", () => {
  const WANG = "王子猷居山阴，夜大雪眠觉开室命酌酒四望皎然。因起彷徨，咏左思《招隐》诗。忽忆戴安道。经宿方至，造门不前而返。";

  it("sharesMaterialContent：共享 3 个连续汉字，或 2 个 6 字母以上的英文词", () => {
    expect(sharesMaterialContent(WANG, "下面有关文言实词解释有误的是( )经宿方至宿：住宿")).toBe(true);
    expect(sharesMaterialContent(WANG, "下列有关武汉传统小吃书写有误的一项是( )麻元子")).toBe(false);
    expect(sharesMaterialContent("people use ducks to protect their grapes", "Why do people like ducks?")).toBe(false);
    expect(sharesMaterialContent("people use ducks to protect their grapes", "Do people protect their grapes?")).toBe(true);
  });

  it("inferMaterialMembers：连续两题无关就停，成员到最后一道有关的题（2023答案 第 2 节 1~3）", () => {
    const candidates = [
      { number: "1", stem: "下面有关文言实词解释有误的是( )", text: "下面有关文言实词解释有误的是( )经宿方至宿：住宿" },
      { number: "2", stem: "下列说法不正确的一项( )", text: "下列说法不正确的一项( )文章表现出了王子猷洒脱率性的性格。" },
      { number: "3", stem: "划线句子断句正确的是( )", text: "划线句子断句正确的是( )" },
      { number: "4", stem: "下列有关武汉传统小吃书写有误的一项是( )", text: "麻元子糊米酒" },
      { number: "5", stem: "下面哪个场景更可能出现在生活中？( )", text: "举头望明月" },
    ];
    expect(inferMaterialMembers(WANG, candidates)).toEqual(["1", "2", "3"]);
  });

  it("中间夹一道看不出关系的短题干也不断（2020答案「（图片题）」）", () => {
    const candidates = [
      { number: "20", stem: "例句:顾坐席", text: "王子猷" },
      { number: "21", stem: "（图片题）谁", text: "" },
      { number: "22", stem: "下列与文章不符的一项是", text: "" },
      { number: "23", stem: "无关", text: "无关" },
    ];
    expect(inferMaterialMembers(WANG, candidates)).toEqual(["20", "21", "22"]);
  });

  it("「文章」出现在选项里不算指向前文——只看题干", () => {
    const candidates = [{ number: "16", stem: "下列说法正确的一项是()", text: "《得道多助》是一篇文章" }];
    expect(inferMaterialMembers(WANG, candidates)).toEqual([]);
  });

  it("完形填空：材料正文里的编号空格就是成员（2022答案 第 11 页）", () => {
    const cloze = "The 25._________has kept him from training. In 2014 Su got a role for his skiing 26.___. to 27.___________ in Beijing";
    expect(blankMemberNumbers(cloze)).toEqual(["25", "26", "27"]);
    expect(inferMaterialMembers(cloze, [{ number: "99", stem: "", text: "" }])).toEqual(["25", "26", "27"]);
    expect(blankMemberNumbers("没有空格的 1.5 千克")).toEqual([]);
  });
});
