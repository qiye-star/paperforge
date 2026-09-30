/** 溯源映射：trace.steps → Stepper 步骤；引用清单 → 行 + 「另有 N 项」。 */
import { describe, expect, it } from "vitest";

import type { QuestionTrace, TraceReferences, TraceStep } from "@jianti/api-client";

import { formatTraceTime, referenceSummary, traceSteps } from "./traceModel";

function step(patch: Partial<TraceStep> & Pick<TraceStep, "key">): TraceStep {
  return { title: patch.key, at: null, actor: null, detail: {}, ...patch };
}

describe("traceSteps", () => {
  const trace: Pick<QuestionTrace, "steps"> = {
    steps: [
      step({ key: "source_school", title: "来源学校", detail: { schoolName: "实验中学" } }),
      step({
        key: "uploaded",
        title: "上传原卷",
        at: "2026-09-01T02:00:00Z",
        actor: "李老师",
        detail: { documentName: "期中卷", sectionName: "选择题", questionNumber: "3", pageNumber: 2 },
      }),
      step({ key: "reviewed", title: "审核入库", at: "2026-09-02T02:00:00Z", detail: { documentName: "期中卷", questionNumber: "3", pageNumber: 2 } }),
      step({ key: "shared", title: "共享到校本库", at: "2026-09-10T02:00:00Z", actor: "李老师" }),
      step({ key: "adopted", title: "采纳进公共题库", at: "2026-09-21T02:00:00Z", actor: "平台运营", detail: { sourceDeleted: true } }),
      step({ key: "referenced", title: "被试卷引用", at: "2026-09-22T02:00:00Z", detail: { paperCount: 4, assignmentCount: 0, schoolCount: 2 } }),
    ],
  };

  it("keeps the server order and titles, and does not invent steps", () => {
    const steps = traceSteps(trace);
    expect(steps.map((s) => s.key)).toEqual(["source_school", "uploaded", "reviewed", "shared", "adopted", "referenced"]);
    expect(steps.map((s) => s.title)).toEqual(["来源学校", "上传原卷", "审核入库", "共享到校本库", "采纳进公共题库", "被试卷引用"]);
  });

  it("marks everything done except the last step, which is the current one", () => {
    const steps = traceSteps(trace);
    expect(steps.slice(0, -1).every((s) => s.status === "done")).toBe(true);
    expect(steps.at(-1)!.status).toBe("current");
  });

  it("writes school name, upload facts, actors, sourceDeleted note and reference totals into meta", () => {
    const meta = Object.fromEntries(traceSteps(trace).map((s) => [s.key, s.meta]));
    expect(meta.source_school).toBe("实验中学");
    expect(meta.uploaded).toBe("上传人 李老师 · 期中卷 · 选择题 · 第 3 题 · 第 2 页");
    expect(meta.reviewed).toBe("期中卷 · 第 3 题 · 第 2 页");
    expect(meta.shared).toBe("共享人 李老师");
    expect(meta.adopted).toBe("操作人 平台运营 · 源题已被删除，公共题副本不受影响");
    expect(meta.referenced).toBe("试卷 4 份 · 作业 0 个 · 涉及 2 所学校");
  });

  it("omits time for steps without one and leaves meta undefined when there is nothing to say", () => {
    const [first] = traceSteps({ steps: [step({ key: "shared", title: "共享到校本库" })] });
    expect(first!.time).toBeUndefined();
    expect(first!.meta).toBeUndefined();
  });

  it("does not mention schools in the school-side view (schoolCount null) and handles an empty trace", () => {
    const [ref] = traceSteps({ steps: [step({ key: "referenced", detail: { paperCount: 1, assignmentCount: 1, schoolCount: null } })] });
    expect(ref!.meta).toBe("试卷 1 份 · 作业 1 个");
    expect(traceSteps({ steps: [] })).toEqual([]);
  });

  it("formats times as a local 分钟 stamp and tolerates bad input", () => {
    expect(formatTraceTime("2026-09-30T06:05:00Z")).toMatch(/^2026-09-30 \d{2}:05$/);
    expect(formatTraceTime(null)).toBeUndefined();
    expect(formatTraceTime("not a date")).toBeUndefined();
  });
});

describe("referenceSummary", () => {
  const references: TraceReferences = {
    papers: [
      { paperId: "p1", title: "期中卷", tenantName: "育才小学", creatorName: "王老师", updatedAt: "2026-09-22T02:00:00Z" },
      { paperId: "p2", title: "月考卷", tenantName: null, creatorName: null, updatedAt: "2026-09-23T02:00:00Z" },
    ],
    assignments: [{ assignmentId: "a1", title: "周末作业", tenantName: "实验中学", createdAt: "2026-09-23T02:00:00Z" }],
    totalPapers: 7,
    totalAssignments: 1,
  };

  it("lists rows with tenant names and computes how many were not listed", () => {
    const summary = referenceSummary(references);
    expect(summary.papers.rows).toHaveLength(2);
    expect(summary.papers.rows[0]!.meta).toContain("育才小学 · 王老师");
    expect(summary.papers.more).toBe(5);
    expect(summary.assignments.more).toBe(0);
    expect(summary.totalPapers).toBe(7);
    expect(summary.empty).toBe(false);
  });

  it("never reports a negative remainder and detects the empty case", () => {
    expect(referenceSummary({ ...references, totalPapers: 1 }).papers.more).toBe(0);
    expect(referenceSummary({ papers: [], assignments: [], totalPapers: 0, totalAssignments: 0 }).empty).toBe(true);
  });
});
