/**
 * `lib/answerImportQuestions.ts` 的两个纯函数（findings fix round 2，finding #6）。
 *
 * 此前 `flattenReviewQuestions` 导出却没有测试，而"可搜索下拉框"的**过滤 + 50 条上限**散在组件里，
 * 没有接缝可以断言。本轮把过滤/截断提成 `filterQuestionOptions`，两条在这里钉死。
 */
import { describe, expect, it } from "vitest";

import type { components } from "@jianti/api-client";

import {
  MAX_QUESTION_OPTIONS,
  filterQuestionOptions,
  flattenReviewQuestions,
  type AnswerQuestionOption,
} from "./answerImportQuestions";

type DocumentReviewOut = components["schemas"]["DocumentReviewOut"];
type ReviewQuestion = DocumentReviewOut["sections"][number]["questions"][number];

function question(id: string, number: string, stem: string): ReviewQuestion {
  return { id, number, stem } as unknown as ReviewQuestion;
}

/** 只搭 `flattenReviewQuestions` 读的两个字段（sections[].label, sections[].questions[]）。 */
function review(
  sections: Array<{ label: string; questions: ReviewQuestion[] }>,
): DocumentReviewOut {
  return {
    sections: sections.map((section, index) => ({
      id: `s-${index}`,
      isQuestionSection: true,
      label: section.label,
      missingNumbers: [],
      ordinal: index + 1,
      pageFrom: null,
      pageTo: null,
      questions: section.questions,
      subject: null,
    })),
  } as unknown as DocumentReviewOut;
}

describe("flattenReviewQuestions", () => {
  it("按分节顺序 + 节内题目顺序拍平，并映射四个字段", () => {
    const options = flattenReviewQuestions(
      review([
        { label: "选择题", questions: [question("q-1", "1", "下列正确的是"), question("q-2", "2", "下列说法错误的是")] },
        { label: "填空题", questions: [question("q-7", "7", "求导的结果是")] },
      ]),
    );

    expect(options).toEqual<AnswerQuestionOption[]>([
      { id: "q-1", number: "1", sectionLabel: "选择题", stem: "下列正确的是" },
      { id: "q-2", number: "2", sectionLabel: "选择题", stem: "下列说法错误的是" },
      { id: "q-7", number: "7", sectionLabel: "填空题", stem: "求导的结果是" },
    ]);
  });

  it("没有分节（或分节里没有题目）时是空列表", () => {
    expect(flattenReviewQuestions(review([]))).toEqual([]);
    expect(flattenReviewQuestions(review([{ label: "选择题", questions: [] }]))).toEqual([]);
  });
});

describe("filterQuestionOptions", () => {
  const OPTIONS: AnswerQuestionOption[] = [
    { id: "q-1", number: "1", sectionLabel: "选择题", stem: "下列正确的是" },
    { id: "q-2", number: "2", sectionLabel: "填空题", stem: "求导的结果是" },
    { id: "q-12", number: "12", sectionLabel: "解答题", stem: "证明 DERIVATIVE 存在" },
  ];

  it("空查询（或纯空白）原样返回全部", () => {
    expect(filterQuestionOptions(OPTIONS, "")).toEqual(OPTIONS);
    expect(filterQuestionOptions(OPTIONS, "   ")).toEqual(OPTIONS);
  });

  it("按题号匹配", () => {
    expect(filterQuestionOptions(OPTIONS, "12").map((option) => option.id)).toEqual(["q-12"]);
  });

  it("按分节名匹配", () => {
    expect(filterQuestionOptions(OPTIONS, "填空").map((option) => option.id)).toEqual(["q-2"]);
  });

  it("按题干匹配，且大小写不敏感", () => {
    expect(filterQuestionOptions(OPTIONS, "derivative").map((option) => option.id)).toEqual(["q-12"]);
  });

  it("查不到时返回空列表", () => {
    expect(filterQuestionOptions(OPTIONS, "不存在的关键字")).toEqual([]);
  });

  it(`最多返回 ${MAX_QUESTION_OPTIONS} 条（截断保留前 N 条，顺序不变）`, () => {
    const many: AnswerQuestionOption[] = Array.from({ length: MAX_QUESTION_OPTIONS + 10 }, (_, index) => ({
      id: `q-${index + 1}`,
      number: String(index + 1),
      sectionLabel: "选择题",
      stem: `第 ${index + 1} 题的题干`,
    }));

    const capped = filterQuestionOptions(many, "");
    expect(capped).toHaveLength(MAX_QUESTION_OPTIONS);
    expect(capped[0]?.id).toBe("q-1");
    expect(capped[MAX_QUESTION_OPTIONS - 1]?.id).toBe(`q-${MAX_QUESTION_OPTIONS}`);

    // 过滤后仍然受同一个上限约束。
    expect(filterQuestionOptions(many, "题干")).toHaveLength(MAX_QUESTION_OPTIONS);
  });
});
