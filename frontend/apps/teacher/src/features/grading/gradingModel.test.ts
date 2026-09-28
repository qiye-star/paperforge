/**
 * 批改台纯函数：分数校验、发布预估、得分率文案、题库链接、错误文案（只按 code）。
 */
import { ApiError } from "@jianti/api-client";
import { describe, expect, it } from "vitest";

import { makeAnswerRow, makeRow, makeScore } from "./gradingFixtures";
import {
  bankLinkForTag,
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

  it("状态词：没交显示「未交」", () => {
    expect(scoreStateLabel(makeScore({ needsReview: true, score: null }), false)).toBe("未交");
    expect(scoreStateLabel(makeScore({ needsReview: true, score: null }))).toBe("待打分");
  });
});
