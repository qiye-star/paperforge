// @vitest-environment happy-dom
/**
 * 作业重练记录页（docs/plan/13c）：锁定的三种原因、解锁后的开始 / 继续、历次记录、开始后跳到练习会话页。
 */
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  $,
  $$,
  currentPath,
  installFetch,
  jsonResponse,
  makeAssignment,
  mountAt,
  problem,
  settle,
  type FetchStub,
  type PageMount,
} from "../answering/testHarness";
import { RetryPage } from "./RetryPage";
import { attemptNumber, lockedMessage, openAttempt } from "./retryView";

async function click(element: Element | null) {
  if (!element) throw new Error("元素不存在");
  await act(async () => {
    (element as HTMLElement).click();
  });
}

let stub: FetchStub;
let page: PageMount | null = null;

const PATH = "/api/student/assignments/s-1/retries";

function overview(over: Record<string, unknown> = {}) {
  return {
    settings: { enabled: true, reveal: "after_published", questionMode: "swap" },
    unlocked: true,
    reason: null,
    revealAt: null,
    attempts: [],
    ...over,
  };
}

async function open(body: unknown) {
  stub.on("GET", PATH, () => jsonResponse(body));
  stub.on("GET", "/api/student/assignments", () => jsonResponse([makeAssignment({ submissionId: "s-1", title: "第三单元作业" })]));
  page = await mountAt("/assignments/s-1/retries", [
    { path: "/assignments/:submissionId/retries", element: <RetryPage /> },
    { path: "/practice/:sessionId", element: <div data-probe="session" /> },
  ]);
  await settle();
}

beforeEach(() => {
  stub = installFetch();
});
afterEach(async () => {
  await page?.unmount();
  page = null;
  vi.unstubAllGlobals();
});

describe("retryView", () => {
  it("三种锁定原因的说法；预计时刻只在有 revealAt 时给", () => {
    expect(lockedMessage("disabled", null).title).toContain("没有开放");
    expect(lockedMessage("not_submitted", null).title).toContain("交上去");
    expect(lockedMessage("not_revealed", null).detail).toContain("发布成绩");
    expect(lockedMessage("not_revealed", "2026-10-08T10:30:00Z").detail).toMatch(/预计 \d+月\d+日 \d\d:\d\d 起/);
  });

  it("续做的是最近一次没做完的；序号从总数往下数", () => {
    const done = { id: "a", startedAt: "", finishedAt: "x", score: { correct: 1, total: 2 } };
    const open = { id: "b", startedAt: "", finishedAt: null, score: { correct: 0, total: 2 } };
    expect(openAttempt([done, done])).toBeNull();
    expect(openAttempt([open, done])?.id).toBe("b");
    expect([0, 1, 2].map((index) => attemptNumber(3, index))).toEqual([3, 2, 1]);
  });
});

describe("RetryPage", () => {
  it("设置说明：练习不计入作业成绩、题目来源、答案何时公布", async () => {
    await open(overview());
    const text = document.body.textContent ?? "";
    expect(text).toContain("重练 · 第三单元作业");
    expect(text).toContain("练习成绩不计入作业成绩");
    expect(text).toContain("换一批相似的题");
    expect(text).toContain("老师发布成绩之后");
  });

  it.each([
    ["disabled", "没有开放"],
    ["not_submitted", "交上去"],
    ["not_revealed", "答案还没公布"],
  ])("锁着（%s）：不出现开始按钮，说明原因", async (reason, phrase) => {
    await open(overview({ unlocked: false, reason }));
    expect($("[data-start-retry]")).toBeNull();
    expect($(`[data-retry-locked="${reason}"]`)?.textContent).toContain(phrase);
  });

  it("解锁后点开始：POST 后跳到练习会话页", async () => {
    stub.on("POST", PATH, () => jsonResponse({ id: "ps-9", mode: "assignment_retry" }));
    await open(overview());
    await click($("[data-start-retry]"));
    await settle();
    expect(stub.callsTo("POST", PATH)).toHaveLength(1);
    expect(currentPath()).toBe("/practice/ps-9");
  });

  it("有没做完的一次：按钮是「继续上次的」，记录里有「继续」链接", async () => {
    await open(
      overview({
        attempts: [
          { id: "ps-2", startedAt: "2026-10-01T08:00:00Z", finishedAt: null, score: { correct: 0, total: 4 } },
          { id: "ps-1", startedAt: "2026-09-30T08:00:00Z", finishedAt: "2026-09-30T08:10:00Z", score: { correct: 3, total: 4 } },
        ],
      }),
    );
    expect($("[data-start-retry]")?.textContent).toContain("继续上次的");
    const rows = $$("[data-attempt]");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("第 2 次"),
      expect.stringContaining("第 1 次"),
    ]);
    expect(rows[0]?.textContent).toContain("没做完");
    expect(rows[1]?.textContent).toContain("答对 3 / 4");
    expect(rows[1]?.querySelector("a")?.getAttribute("href")).toBe("/practice/ps-1");
  });

  it("开始时服务端说仍未解锁：提示刷新，不跳页", async () => {
    stub.on("POST", PATH, () => problem(409, "retry_unavailable", { reason: "not_revealed" }));
    await open(overview());
    await click($("[data-start-retry]"));
    await settle();
    expect($("[role=alert]")?.textContent).toContain("现在还不能重练");
    expect(currentPath()).toBe("/assignments/s-1/retries");
  });

  it("找不到这份作业（404）：给回到作业的链接", async () => {
    stub.on("GET", PATH, () => problem(404, "not_found"));
    stub.on("GET", "/api/student/assignments", () => jsonResponse([]));
    page = await mountAt("/assignments/s-1/retries", [
      { path: "/assignments/:submissionId/retries", element: <RetryPage /> },
    ]);
    await settle();
    expect(document.body.textContent).toContain("找不到这份作业");
  });
});
