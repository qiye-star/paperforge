/**
 * 批改台纯函数：分数校验、发布预估、得分率文案、题库链接、错误文案（只按 code）。
 */
import { ApiError } from "@jianti/api-client";
import { describe, expect, it } from "vitest";

import { makeAnswerRow, makeItem, makeRow, makeScore } from "./gradingFixtures";
import {
  appendComment,
  autoScoreOf,
  averageRate,
  bankLinkForTag,
  composeScore,
  defaultQuestionId,
  groupItems,
  scoreButtonValues,
  stepDigit,
  describeGradingError,
  formatRate,
  formatScore,
  isWeakRate,
  parseView,
  pendingCount,
  publishPlan,
  rejectableSubmissions,
  rowPendingCount,
  scoreStateLabel,
  sortSubmissionRows,
  splitSubmissionRows,
  validateScoreInput,
} from "./gradingModel";

describe("validateScoreInput", () => {
  it("0～满分、0.5 步长", () => {
    expect(validateScoreInput("0", 10)).toEqual({ score: 0 });
    expect(validateScoreInput("7.5", 10)).toEqual({ score: 7.5 });
    expect(validateScoreInput(" 10 ", 10)).toEqual({ score: 10 });
    expect(validateScoreInput("", 10)).toEqual({ error: "请输入分数" });
    expect(validateScoreInput("abc", 10)).toEqual({ error: "请输入数字" });
    expect(validateScoreInput("-0.5", 10)).toEqual({ error: "分数应在 0～10 之间" });
    expect(validateScoreInput("10.5", 10)).toEqual({ error: "分数应在 0～10 之间" });
    expect(validateScoreInput("2.25", 10)).toEqual({ error: "分数须是 0.5 的整数倍" });
  });
});

describe("publishPlan / rejectableSubmissions", () => {
  const rows = [
    makeRow({ id: "s-01", name: "甲", status: "reviewed" }),
    makeRow({ id: "s-02", name: "乙", status: "ai_graded", pendingCount: 2 }),
    makeRow({ id: "s-03", name: "丙", status: "ai_grading" }),
    makeRow({ id: "s-04", name: "丁", status: "submitted" }),
    makeRow({ id: "s-05", name: "戊", status: "published" }),
    makeRow({ id: "s-06", name: "己", status: "in_progress" }),
    makeRow({ id: "s-07", name: "庚", status: "assigned" }),
    makeRow({ id: "s-08", name: "辛", status: "ai_graded", pendingCount: 0 }),
  ];

  it("将发布 = reviewed；跳过 = 已交未复核；已发布与未交卷都不算", () => {
    expect(publishPlan(rows)).toEqual({ publish: 1, skip: 4 });
    expect(publishPlan([])).toEqual({ publish: 0, skip: 0 });
  });

  it("可驳回 = ai_graded 且还有待复核", () => {
    expect(rejectableSubmissions(rows).map((row) => row.id)).toEqual(["s-02"]);
  });
});

describe("文案", () => {
  it("formatRate：null →「暂无数据」；isWeakRate 对 null 为假，< 0.7 为真", () => {
    expect(formatRate(null)).toBe("暂无数据");
    expect(formatRate(0.456)).toBe("46%");
    expect(isWeakRate(null)).toBe(false);
    expect(isWeakRate(0.69)).toBe(true);
    expect(isWeakRate(0.7)).toBe(false);
  });

  it("formatScore：整数不带小数，半分一位，null 为「—」", () => {
    expect(formatScore(7)).toBe("7");
    expect(formatScore(6.5)).toBe("6.5");
    expect(formatScore(null)).toBe("—");
  });

  it("parseView：未知值落回按题目", () => {
    expect(parseView(null)).toBe("questions");
    expect(parseView("students")).toBe("students");
    expect(parseView("report")).toBe("report");
    expect(parseView("xx")).toBe("questions");
  });

  it("bankLinkForTag：/bank?tag=…（编码）", () => {
    expect(bankLinkForTag("一元二次方程")).toBe(`/bank?tag=${encodeURIComponent("一元二次方程")}`);
    expect(bankLinkForTag("a&b")).toBe("/bank?tag=a%26b");
  });

  it("describeGradingError 只按 code 分支，不看 detail", () => {
    expect(describeGradingError(new ApiError("assignment_closed", 409, "随便什么", {}))).toBe("作业已关闭，不能再改分、采纳或写评语");
    expect(describeGradingError(new ApiError("weird", 500, "作业已关闭", {}))).toBe("操作失败（weird）");
    expect(describeGradingError(new Error("x"))).toBe("网络异常，请稍后重试");
  });
});

describe("未交的提交不算待复核（红圈只给需要老师处理的）", () => {
  it("按题目：未开始 / 作答中的空分不计入待复核", () => {
    const rows = [
      { ...makeAnswerRow("s-01", "甲", { needsReview: true, score: null }), status: "assigned" as const },
      { ...makeAnswerRow("s-02", "乙", { needsReview: true, score: null }), status: "in_progress" as const },
      makeAnswerRow("s-03", "丙", { needsReview: true, score: 4 }),
    ];
    expect(pendingCount(rows)).toBe(1);
  });

  it("按学生：未交的行待复核数按 0，排序也按 0", () => {
    const unsubmitted = makeRow({ id: "s-01", name: "甲", status: "assigned", pendingCount: 12 });
    const submitted = makeRow({ id: "s-02", name: "乙", status: "ai_graded", pendingCount: 2 });
    expect(rowPendingCount(unsubmitted)).toBe(0);
    expect(rowPendingCount(submitted)).toBe(2);
    expect(sortSubmissionRows([unsubmitted, submitted]).map((row) => row.id)).toEqual(["s-02", "s-01"]);
  });

  it("按学生分组：待批改（已交未发布）→ 已批改（已发布，按学号）→ 未提交（按学号）", () => {
    const rows = [
      makeRow({ id: "s-03", name: "丙", status: "published" }),
      makeRow({ id: "s-01", name: "甲", status: "ai_graded", pendingCount: 1 }),
      makeRow({ id: "s-02", name: "乙", status: "reviewed" }),
      makeRow({ id: "s-05", name: "戊", status: "assigned" }),
      makeRow({ id: "s-04", name: "丁", status: "published" }),
      makeRow({ id: "s-06", name: "己", status: "in_progress" }),
    ];
    const { todo, done, unsubmitted } = splitSubmissionRows(rows);
    expect(todo.map((row) => row.id)).toEqual(["s-01", "s-02"]);
    expect(done.map((row) => row.id)).toEqual(["s-03", "s-04"]);
    expect(unsubmitted.map((row) => row.id)).toEqual(["s-05", "s-06"]);
    expect(rows.map((row) => row.id)).toEqual(["s-03", "s-01", "s-02", "s-05", "s-04", "s-06"]);
  });

  it("状态词：没交显示「未交」", () => {
    expect(scoreStateLabel(makeScore({ needsReview: true, score: null }), false)).toBe("未交");
    expect(scoreStateLabel(makeScore({ needsReview: true, score: null }))).toBe("待打分");
  });
});

describe("客观题分组 / 默认选中", () => {
  const single = makeItem({ questionId: "q-1" }, { type: "single" });
  const multiple = makeItem({ questionId: "q-2" }, { type: "multiple" });
  const fill = makeItem({ questionId: "q-3" }, { type: "fill" });
  const auto = makeAnswerRow("s-01", "甲", { score: 5, gradedBy: "auto", confirmed: true, needsReview: false });
  const pending = makeAnswerRow("s-01", "甲", { score: null, needsReview: true });

  it("填空 / 解答一律进「需要批改」；选择题只有待复核作答时才进；作答未加载的选择题先算已自动判分", () => {
    const answers = new Map([
      ["q-1", { item: single, answers: [auto] }],
      ["q-2", { item: multiple, answers: [pending] }],
    ]);
    const groups = groupItems([single, multiple, fill], answers);
    expect(groups.grading.map((item) => item.questionId)).toEqual(["q-2", "q-3"]);
    expect(groups.objective.map((item) => item.questionId)).toEqual(["q-1"]);
    expect(groupItems([single, fill], new Map()).objective.map((item) => item.questionId)).toEqual(["q-1"]);
  });

  it("默认选中第一道需要批改的题，没有就第一题", () => {
    expect(defaultQuestionId([single, fill], new Map())).toBe("q-3");
    expect(defaultQuestionId([single, multiple], new Map())).toBe("q-1");
    expect(defaultQuestionId([], new Map())).toBe("");
  });

  it("averageRate 忽略 null，全无数据时是 null", () => {
    expect(averageRate([1, 0.5, null, undefined])).toBe(0.75);
    expect(averageRate([null])).toBeNull();
  });
});

describe("分数按钮排", () => {
  it("按钮是 0～满分整数部分；半分叠加不超过满分；x.5 满分能选到", () => {
    expect(scoreButtonValues(5)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(scoreButtonValues(2.5)).toEqual([0, 1, 2]);
    expect(composeScore(2, true, 2.5)).toBe(2.5);
    expect(composeScore(10, true, 10)).toBeNull();
    expect(composeScore(3, false, 10)).toBe(3);
  });

  it("自动给分标记：主观题看 aiScore，客观题看自动判的 score，老师改过的客观题没有", () => {
    expect(autoScoreOf(makeScore({ aiScore: 7, score: 6, gradedBy: "teacher" }))).toBe(7);
    expect(autoScoreOf(makeScore({ score: 5, gradedBy: "auto" }))).toBe(5);
    expect(autoScoreOf(makeScore({ score: 3, gradedBy: "teacher" }))).toBeNull();
  });

  it("appendComment：空框直接放入，已有内容时用「；」接上，最长 1000", () => {
    expect(appendComment("", "很好")).toBe("很好");
    expect(appendComment("步骤清楚 ", "继续保持")).toBe("步骤清楚；继续保持");
    expect(appendComment("步骤清楚；", "继续保持")).toBe("步骤清楚；继续保持");
    expect(appendComment("a".repeat(999), "bc")).toHaveLength(1000);
  });
});

describe("stepDigit（先按 1 再按 0，600ms 内算 10）", () => {
  it("满分 < 10：数字立即落分，超满分忽略", () => {
    expect(stepDigit(null, 1, 5)).toEqual({ commit: 1, pending: null });
    expect(stepDigit(null, 0, 5)).toEqual({ commit: 0, pending: null });
    expect(stepDigit(null, 7, 5)).toEqual({ commit: null, pending: null });
  });

  it("满分 ≥ 10：能当十位的数字先待定；第二位组成合法两位数就落两位数", () => {
    expect(stepDigit(null, 1, 12)).toEqual({ commit: null, pending: 1 });
    expect(stepDigit(1, 0, 12)).toEqual({ commit: 10, pending: null });
    expect(stepDigit(1, 2, 12)).toEqual({ commit: 12, pending: null });
    expect(stepDigit(null, 2, 12)).toEqual({ commit: 2, pending: null });
    expect(stepDigit(null, 2, 20)).toEqual({ commit: null, pending: 2 });
  });

  it("第二位组不成合法两位数：丢掉第一位，按新按键处理（只落一次分）", () => {
    expect(stepDigit(1, 5, 12)).toEqual({ commit: 5, pending: null });
    expect(stepDigit(1, 1, 10)).toEqual({ commit: null, pending: 1 });
  });
});
