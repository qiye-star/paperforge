import { describe, expect, it } from "vitest";

import type { QuestionTrace } from "@jianti/api-client";

import { referenceOverflow, traceStepMeta, traceToSteps } from "./schoolTraceModel";

const EMPTY = {};
const TRACE: QuestionTrace = {
  steps: [
    {
      key: "uploaded",
      title: "上传原卷",
      at: "2026-09-18T01:00:00Z",
      actor: "王老师",
      detail: { documentName: "八上期中卷", sectionName: "一、选择题", questionNumber: "3", pageNumber: 2 },
    },
    { key: "reviewed", title: "审核入库", at: "2026-09-18T02:00:00Z", actor: null, detail: EMPTY },
    { key: "shared", title: "共享到校本库", at: "2026-09-20T02:05:00Z", actor: "王老师", detail: EMPTY },
    { key: "referenced", title: "被试卷引用", at: "2026-09-25T03:00:00Z", actor: null, detail: { paperCount: 2, assignmentCount: 1 } },
  ],
  references: { papers: [], assignments: [], totalPapers: 2, totalAssignments: 1 },
};

describe("traceToSteps", () => {
  it("keeps server order and titles, marks only the latest step as current", () => {
    const steps = traceToSteps(TRACE);
    expect(steps.map((step) => step.title)).toEqual(["上传原卷", "审核入库", "共享到校本库", "被试卷引用"]);
    expect(steps.map((step) => step.status)).toEqual(["done", "done", "done", "current"]);
  });

  it("formats times in Beijing time and composes meta lines", () => {
    const steps = traceToSteps(TRACE);
    expect(steps[2]!.time).toBe("2026-09-20 10:05");
    expect(steps[0]!.meta).toBe("王老师 · 八上期中卷 · 一、选择题 · 第 3 题 · 第 2 页");
    expect(steps[2]!.meta).toBe("王老师 共享给全校教师");
    expect(steps[3]!.meta).toBe("2 份试卷 · 1 份作业");
  });

  it("falls back for legacy data without an actor, and handles empty traces", () => {
    expect(traceStepMeta({ key: "shared", title: "共享到校本库", at: null, actor: null, detail: EMPTY })).toBe("共享给全校教师");
    expect(traceStepMeta({ key: "uploaded", title: "上传原卷", at: null, actor: null, detail: { documentName: "卷" } })).toBe("未知教师 · 卷");
    expect(traceToSteps(undefined)).toEqual([]);
    expect(traceToSteps({ steps: [], references: TRACE.references })).toEqual([]);
  });
});

describe("referenceOverflow", () => {
  it("only speaks up when the list was capped", () => {
    expect(referenceOverflow(3, 3)).toBeNull();
    expect(referenceOverflow(80, 50)).toBe("共 80 份，仅列出最近 50 份");
  });
});
