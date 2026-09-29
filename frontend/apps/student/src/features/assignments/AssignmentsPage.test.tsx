// @vitest-environment happy-dom
/**
 * 作业首页（Task 17）：摘要计数、最近要交大卡（最早截止的未交作业、< 6 小时琥珀、天青进度环）、未交行的进度条、
 * 状态文案、筛选、
 * 已出分行的得分与「查看结果」、截止 / 关闭后只读、空状态、右侧小卡只用真实数据、文案无「AI」与无朱红令牌类。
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
  PRACTICE_OPTIONS,
  problem,
  settle,
  type FetchStub,
  type PageMount,
} from "../answering/testHarness";
import { AssignmentsPage } from "./AssignmentsPage";

let stub: FetchStub;
let page: PageMount | null = null;

const HOUR = 3600_000;

function iso(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

function openPage(list: unknown, extras: { mistakes?: unknown; options?: unknown } = {}) {
  stub.on("GET", "/api/student/assignments", () => jsonResponse(list));
  stub.on("GET", "/api/student/mistakes", () => (extras.mistakes === undefined ? problem(500, "internal_error") : jsonResponse(extras.mistakes)));
  stub.on("GET", "/api/student/practice/options", () => jsonResponse(extras.options ?? PRACTICE_OPTIONS));
  return mountAt("/", [
    { path: "/", element: <AssignmentsPage /> },
  ]);
}

function row(submissionId: string): HTMLElement {
  const hit = $(`[data-submission-id="${submissionId}"]`);
  if (!hit) throw new Error(`没有 ${submissionId} 这一行`);
  return hit;
}

async function click(element: Element | null) {
  if (!element) throw new Error("元素不存在");
  await act(async () => {
    (element as HTMLElement).click();
  });
}

const LIST = [
  makeAssignment({ submissionId: "s-later", title: "《背影》· 阅读理解", status: "assigned", dueAt: iso(30 * HOUR) }),
  makeAssignment({
    submissionId: "s-soon",
    title: "一次函数 · 课时练习（二）",
    status: "in_progress",
    dueAt: iso(3 * HOUR),
    answerMode: "both",
    questionCount: 12,
    answeredCount: 3,
  }),
  makeAssignment({ submissionId: "s-grading", title: "Unit 3 · 单元小测", status: "grading", submittedAt: iso(-24 * HOUR) }),
  makeAssignment({ submissionId: "s-done", title: "实数 · 单元检测", status: "published", totalScore: 92, maxScore: 100 }),
  makeAssignment({ submissionId: "s-past", title: "声现象 · 课后练习", status: "assigned", pastDue: true, dueAt: iso(-48 * HOUR) }),
  makeAssignment({ submissionId: "s-closed", title: "机械运动 · 小测", status: "in_progress", closed: true }),
];

beforeEach(() => {
  stub = installFetch();
});

afterEach(async () => {
  if (page) await page.unmount();
  page = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("作业首页", () => {
  it("摘要：待完成只算还能作答的；批改中、已出分各自计数", async () => {
    page = await openPage(LIST);
    await settle();
    const summary = $("[data-summary]")?.textContent ?? "";
    expect(summary).toContain("2 份作业待完成");
    expect(summary).toContain("1 份老师正在批改");
    expect(summary).toContain("1 份已出分");
  });

  it("最近要交：截止最早的未交作业；不到 6 小时用琥珀；按钮「继续作答」进作答页", async () => {
    page = await openPage(LIST);
    await settle();
    const card = $("[data-due-card]");
    expect(card?.textContent).toContain("一次函数 · 课时练习（二）");
    expect(card?.textContent).toContain("还剩 2 小时");
    expect(card?.textContent).toContain("在线作答，可拍照上传");
    expect(card?.querySelector("[data-due-soon]")?.getAttribute("data-due-soon")).toBe("true");
    // 进度环：天青（不是得分的绿色），按已答 / 题数画，旁边写「已答 x / N」。
    const ring = card?.querySelector("[data-due-progress] .st-ring");
    expect(ring?.getAttribute("aria-label")).toBe("已答 3 / 12");
    const val = ring?.querySelector("circle.val");
    expect(val?.classList.contains("right")).toBe(false);
    expect((val as SVGElement | null | undefined)?.style.strokeDashoffset).toBe("0.75");
    expect(card?.querySelector("[data-due-progress]")?.textContent).toContain("已答 3 / 12");
    await click([...card!.querySelectorAll("a")].find((a) => a.textContent?.includes("继续作答")) ?? null);
    expect(currentPath()).toBe("/assignments/s-soon");
  });

  it("状态文案：未开始 / 作答中 / 批改中 / 已出分；已出分显示得分与「查看结果」", async () => {
    page = await openPage(LIST);
    await settle();
    const label = (id: string) => row(id).querySelector("[data-status-label]")?.textContent;
    expect(label("s-later")).toBe("未开始");
    expect(label("s-soon")).toBe("作答中");
    expect(label("s-grading")).toBe("批改中");
    expect(label("s-done")).toBe("已出分");
    expect(row("s-done").textContent).toContain("92");
    expect(row("s-done").textContent).toContain("/ 100");
    await click([...row("s-done").querySelectorAll("a")].find((a) => a.textContent === "查看结果") ?? null);
    expect(currentPath()).toBe("/assignments/s-done/result");
  });

  it("列表行：未交的作业带「已答 x / N」进度条；批改中 / 已出分不带；题数为 0 不画", async () => {
    page = await openPage([
      ...LIST,
      makeAssignment({ submissionId: "s-empty", title: "空作业", status: "assigned", questionCount: 0, answeredCount: 0 }),
    ]);
    await settle();
    const progress = (id: string) => row(id).querySelector<HTMLElement>("[data-row-progress]");
    expect(progress("s-soon")?.textContent).toContain("已答 3 / 12");
    expect(progress("s-soon")?.querySelector<HTMLElement>(".sa-prog-track > i")?.style.transform).toBe("scaleX(0.25)");
    expect(progress("s-later")?.textContent).toContain("已答 0 / 10");
    expect(progress("s-past")?.textContent).toContain("已答 0 / 10");
    expect(progress("s-grading")).toBeNull();
    expect(progress("s-done")).toBeNull();
    expect(progress("s-empty")).toBeNull();
  });

  it("截止 / 关闭后只读并标明，只给「查看」", async () => {
    page = await openPage(LIST);
    await settle();
    expect(row("s-past").getAttribute("data-readonly")).toBe("true");
    expect(row("s-past").textContent).toContain("已截止");
    expect(row("s-closed").textContent).toContain("已关闭");
    expect([...row("s-closed").querySelectorAll("a")].map((a) => a.textContent)).toEqual(["查看"]);
    expect(row("s-later").textContent).toContain("开始作答");
  });

  it("筛选：待完成 / 批改中 / 已出分", async () => {
    page = await openPage(LIST);
    await settle();
    await click($('[data-filter="grading"]'));
    await settle(2);
    expect($$("[data-submission-id]").map((element) => element.dataset.submissionId)).toEqual(["s-grading"]);
    await click($('[data-filter="todo"]'));
    await settle(2);
    expect($$("[data-submission-id]").map((element) => element.dataset.submissionId).sort()).toEqual(
      ["s-closed", "s-later", "s-past", "s-soon"],
    );
    await click($('[data-filter="done"]'));
    await settle(2);
    expect($$("[data-submission-id]").map((element) => element.dataset.submissionId)).toEqual(["s-done"]);
  });

  it("没有作业：空状态；右侧小卡拿不到数据就不显示", async () => {
    page = await openPage([]);
    await settle();
    expect(document.body.textContent).toContain("还没有作业");
    expect($("[data-due-card]")).toBeNull();
    expect($('[aria-label="错题本"]')).toBeNull();
  });

  it("错题本 / 今天练一练只用真实数据", async () => {
    page = await openPage(LIST, {
      mistakes: [{ questionId: "q1" }, { questionId: "q2" }],
      options: { ...PRACTICE_OPTIONS, tags: [{ name: "一次函数的图像", count: 12 }, { name: "待定系数法", count: 5 }] },
    });
    await settle();
    expect($('[aria-label="错题本"]')?.textContent).toContain("2道待巩固");
    expect($('[aria-label="今天练一练"]')?.textContent).toContain("一次函数的图像");
  });

  it("作业码：输入后 POST /student/assignments/join，成功直接进作答页", async () => {
    stub.on("POST", "/api/student/assignments/join", () =>
      jsonResponse({ submissionId: "s-new", assignmentId: "a-new", title: "新作业", alreadyJoined: false }),
    );
    page = await openPage(LIST);
    await settle();
    const input = $("#sa-join-code") as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, " ab23-cd45 ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click($("[data-join-by-code] button[type=submit]"));
    await settle();
    expect(stub.callsTo("POST", "/api/student/assignments/join")).toHaveLength(1);
    expect(currentPath()).toBe("/assignments/s-new");
  });

  it("作业码无效或被关闭：留在首页，提示不区分原因", async () => {
    stub.on("POST", "/api/student/assignments/join", () => problem(404, "assignment_code_invalid"));
    page = await openPage(LIST);
    await settle();
    const input = $("#sa-join-code") as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "ZZZZZZZZ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click($("[data-join-by-code] button[type=submit]"));
    await settle();
    expect($("[data-join-error]")?.textContent).toContain("作业码不对");
    expect(currentPath()).toBe("/");
  });

  it("没输入时领取按钮不可点", async () => {
    page = await openPage(LIST);
    await settle();
    expect(($("[data-join-by-code] button[type=submit]") as HTMLButtonElement).disabled).toBe(true);
  });

  it("重练入口：老师开着且已交卷（批改中 / 已出分）才有「重练」；未交的、老师没开的没有", async () => {
    page = await openPage([
      makeAssignment({ submissionId: "s-open", status: "published", retryEnabled: true, totalScore: 8, maxScore: 10 }),
      makeAssignment({ submissionId: "s-grading", status: "grading", retryEnabled: true }),
      makeAssignment({ submissionId: "s-off", status: "published", retryEnabled: false }),
      makeAssignment({ submissionId: "s-todo", status: "assigned", retryEnabled: true }),
    ]);
    await settle();
    const link = (id: string) => row(id).querySelector<HTMLAnchorElement>("[data-retry-link]");
    expect(link("s-open")?.getAttribute("href")).toBe("/assignments/s-open/retries");
    expect(link("s-grading")?.getAttribute("href")).toBe("/assignments/s-grading/retries");
    expect(link("s-off")).toBeNull();
    expect(link("s-todo")).toBeNull();
  });

  it("文本不含「AI」；DOM 不出现朱红令牌类（attention）", async () => {
    page = await openPage(LIST);
    await settle();
    expect(document.body.textContent).not.toContain("AI");
    expect(document.body.querySelectorAll('[class*="attention"]')).toHaveLength(0);
  });
});
