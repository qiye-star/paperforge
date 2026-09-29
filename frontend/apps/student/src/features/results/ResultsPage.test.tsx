// @vitest-environment happy-dom
/** 成绩列表（Task 18）：只列已出分的作业；批改中的只报个数、不显示分数；没有时显示空状态。 */
import type { components } from "@jianti/api-client";
import type { UiMounted } from "@jianti/ui/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { expectNoAiNoAttention, installFetch, jsonResponse, mountAt, type FetchStub } from "./learningTestKit";
import { ResultsPage } from "./ResultsPage";

type MyAssignment = components["schemas"]["MyAssignmentOut"];

function assignment(over: Partial<MyAssignment>): MyAssignment {
  return {
    submissionId: "sub-x",
    assignmentId: "a-x",
    title: "作业",
    dueAt: null,
    answerMode: "online",
    status: "assigned",
    totalScore: null,
    maxScore: 100,
    submittedAt: null,
    closed: false,
    pastDue: false,
    questionCount: 10,
    answeredCount: 0,
    retryEnabled: false,
    ...over,
  };
}

let stub: FetchStub;
let mounted: UiMounted | null = null;

beforeEach(() => {
  stub = installFetch();
});

afterEach(async () => {
  await mounted?.unmount();
  mounted = null;
  vi.unstubAllGlobals();
});

describe("ResultsPage", () => {
  it("只列 published，批改中的只报个数", async () => {
    stub.on("GET", "/api/student/assignments", () =>
      jsonResponse([
        assignment({ submissionId: "s-pub", title: "实数单元检测", status: "published", totalScore: 92, submittedAt: "2026-09-21T08:00:00Z" }),
        assignment({ submissionId: "s-grading", title: "一次函数周测", status: "grading", submittedAt: "2026-09-25T08:00:00Z" }),
        assignment({ submissionId: "s-todo", title: "勾股定理", status: "assigned" }),
      ]),
    );
    mounted = await mountAt(<ResultsPage />, "/results", "/results");
    const { container } = mounted;
    const rows = [...container.querySelectorAll("[data-result-row]")];
    expect(rows.map((row) => row.getAttribute("data-result-row"))).toEqual(["s-pub"]);
    expect(rows[0]?.textContent).toContain("92");
    expect(rows[0]?.querySelector("a")?.getAttribute("href")).toBe("/assignments/s-pub/result");
    expect(container.querySelector("[data-grading-count]")?.getAttribute("data-grading-count")).toBe("1");
    expect(container.textContent).not.toContain("一次函数周测");
    expectNoAiNoAttention(container);
  });

  it("没有已出分的作业时显示空状态", async () => {
    stub.on("GET", "/api/student/assignments", () => jsonResponse([assignment({ status: "in_progress" })]));
    mounted = await mountAt(<ResultsPage />, "/results", "/results");
    expect(mounted.container.textContent).toContain("还没有出分的作业");
    expect(mounted.container.querySelector("[data-result-row]")).toBeNull();
  });
});
