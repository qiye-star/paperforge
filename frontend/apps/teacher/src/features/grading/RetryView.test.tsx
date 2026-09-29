// @vitest-environment happy-dom
/**
 * 批改台「重练」页签（docs/plan/13c）：设置的保存、汇总表、点学生展开逐次逐题、每题正确率、空状态；
 * 只读（没有任何改分入口）；页面标注「不计入作业成绩」；不出现朱红待办类。
 */
import { createQueryClient } from "@jianti/api-client";
import type { QueryClient } from "@tanstack/react-query";
import { clickEl, createUiMount, type UiMounted } from "@jianti/ui/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Harness, callsTo, installFetch, jsonResponse, on, waitFor } from "../assignments/assignmentTestKit";
import { formatRetryScore } from "./retryModel";
import { makeAssignment, makeItem } from "./gradingFixtures";
import { RetryView } from "./RetryView";

let mounted: UiMounted;
let client: QueryClient;

const ITEMS = [makeItem({ questionId: "q-1", position: 1 }, { number: "1" }), makeItem({ questionId: "q-2", position: 2 }, { number: "2" })];

const STUDENTS = [
  {
    studentId: "st-1",
    name: "王小明",
    classId: "c-1",
    attempts: 2,
    lastAt: "2026-10-01T08:00:00Z",
    latest: { correct: 3, total: 4 },
    best: { correct: 4, total: 4 },
  },
  { studentId: "st-2", name: "李小红", classId: "c-1", attempts: 0, lastAt: null, latest: null, best: null },
];

const DETAIL = {
  studentId: "st-1",
  name: "王小明",
  attempts: [
    {
      id: "ps-2",
      startedAt: "2026-10-01T07:50:00Z",
      finishedAt: "2026-10-01T08:00:00Z",
      score: { correct: 1, total: 2 },
      questions: [
        {
          position: 0,
          origin: "original",
          originalQuestionId: "q-1",
          question: { number: "1", type: "single", stem: "一次函数题干", options: [], assets: [], material: null, answer: "B", analysis: "解析" },
          answer: { questionId: "q-1", choiceKeys: ["A"], text: null, selfJudgedCorrect: null },
          correct: false,
        },
        {
          position: 1,
          origin: "swapped",
          originalQuestionId: "q-2",
          question: { number: "2", type: "fill", stem: "换来的填空题", options: [], assets: [], material: null, answer: "3", analysis: null },
          answer: { questionId: "q-9", choiceKeys: null, text: "3", selfJudgedCorrect: null },
          correct: true,
        },
      ],
    },
  ],
};

const q = <T extends Element = HTMLElement>(selector: string) => mounted.container.querySelector<T>(selector);

async function renderView(over: Parameters<typeof makeAssignment>[0] = {}): Promise<void> {
  const assignment = makeAssignment(over);
  await mounted.render(
    <Harness client={client} entry="/assignments/a-1" path="/assignments/:id">
      <RetryView assignment={assignment} items={ITEMS} closed={false} />
    </Harness>,
  );
  await waitFor(() => q("[data-testid=grading-retry]") !== null, "挂载");
}

beforeEach(() => {
  mounted = createUiMount();
  client = createQueryClient();
  installFetch();
  on("GET", "/api/assignments/a-1/retries", () => jsonResponse(STUDENTS));
  on("GET", "/api/assignments/a-1/retries/questions", () =>
    jsonResponse([
      { position: 0, questionId: "q-1", attempted: 4, correct: 1, swapped: 0 },
      { position: 1, questionId: "q-2", attempted: 0, correct: 0, swapped: 0 },
    ]),
  );
  on("GET", "/api/assignments/a-1/retries/students/st-1", () => jsonResponse(DETAIL));
});

afterEach(async () => {
  await mounted.unmount();
  client.clear();
  vi.unstubAllGlobals();
});

describe("formatRetryScore", () => {
  it("有成绩显示「答对 x / y」，没有显示「—」", () => {
    expect(formatRetryScore({ correct: 3, total: 4 })).toBe("答对 3 / 4");
    expect(formatRetryScore(null)).toBe("—");
  });
});

describe("RetryView", () => {
  it("汇总表：次数、最近一次、最高一次；没重练的显示 0 与「—」；标注不计入作业成绩", async () => {
    await renderView();
    await waitFor(() => q("[data-retry-student=st-1]") !== null, "汇总表");
    expect(q("[data-retry-student=st-1]")?.textContent).toContain("2");
    expect(q("[data-retry-student=st-1]")?.textContent).toContain("答对 3 / 4");
    expect(q("[data-retry-student=st-1]")?.textContent).toContain("答对 4 / 4");
    expect(q("[data-retry-student=st-2]")?.textContent).toMatch(/李小红0——/);
    expect(q("[data-testid=grading-retry]")?.textContent).toContain("不计入作业成绩");
    // 没重练过的学生没有展开入口
    expect(q("[data-retry-student=st-2] button")).toBeNull();
  });

  it("点学生展开逐次逐题：作答、对错、标准答案、换题标记；不出现改分入口", async () => {
    await renderView();
    await waitFor(() => q("[data-retry-student=st-1] button") !== null, "学生名可点");
    await clickEl(q("[data-retry-student=st-1] button"));
    await waitFor(() => q("[data-retry-detail=st-1]") !== null, "展开详情");
    const detail = q("[data-retry-detail=st-1]")!;
    expect(detail.textContent).toContain("第 1 次");
    expect(detail.textContent).toContain("答对 1 / 2");
    expect(detail.textContent).toContain("学生答：A");
    expect(detail.textContent).toContain("答错");
    expect(detail.textContent).toContain("标准答案：B");
    expect(detail.textContent).toContain("换题");
    expect(detail.querySelector("input, textarea, [data-action=set-score]")).toBeNull();
  });

  it("每题正确率：有数据显示百分比与次数，没数据显示「暂无数据」", async () => {
    await renderView();
    await waitFor(() => q("[data-retry-question=q-1]") !== null, "每题正确率");
    expect(q("[data-retry-question=q-1]")?.textContent).toContain("25%");
    expect(q("[data-retry-question=q-1]")?.textContent).toContain("答 4 次");
    expect(q("[data-retry-question=q-2]")?.textContent).toContain("暂无数据");
  });

  it("没有学生时给空状态", async () => {
    on("GET", "/api/assignments/a-1/retries", () => jsonResponse([]));
    await renderView();
    await waitFor(() => (q("[data-testid=grading-retry]")?.textContent ?? "").includes("还没有学生"), "空状态");
  });

  it("设置：改了才能保存；PUT retry-settings 带三项；成功 Toast", async () => {
    on("PUT", "/api/assignments/a-1/retry-settings", () => jsonResponse(makeAssignment({ retryReveal: "after_submit" })));
    await renderView();
    const save = () => q<HTMLButtonElement>("[data-retry-save]")!;
    expect(save().disabled).toBe(true);
    const radio = [...mounted.container.querySelectorAll('[role="radio"]')].find((r) => r.textContent === "交卷后立刻");
    await clickEl(radio);
    expect(save().disabled).toBe(false);
    await clickEl(save());
    await waitFor(() => callsTo("PUT", "/api/assignments/a-1/retry-settings").length === 1, "PUT");
    expect(callsTo("PUT", "/api/assignments/a-1/retry-settings")[0]!.body).toEqual({
      enabled: true,
      reveal: "after_submit",
      questionMode: "original",
    });
    expect(document.body.querySelector(".ui-toasts")?.textContent).toContain("已保存重练设置");
  });

  it("不出现朱红待办类", async () => {
    await renderView();
    await waitFor(() => q("[data-retry-student=st-1]") !== null, "汇总表");
    expect(mounted.container.querySelectorAll('[class*="attention"], [class*="danger"]')).toHaveLength(0);
  });
});
