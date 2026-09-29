// @vitest-environment happy-dom
/**
 * 批改台（Task 15）与班级报表（Task 16）的集成契约：真 `createQueryClient()` + 全局打桩的 `fetch` + `MemoryRouter`，
 * 整页挂载真子组件（createUiMount 自带 UiProviders：Toast / 对话框 / motion）。
 *
 * 写操作之后页面上的新数据只来自重新请求（hook 负责失效），用例靠「第二次请求返回新值」证明这一点。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactElement } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";

import { createQueryClient } from "@jianti/api-client";
import type { AssignmentReport, QuestionAnswers, SubmissionRow } from "@jianti/api-client";
import { clickEl, confirmIn, createUiMount, flushMotion, keyOn, typeValue, type UiMounted } from "@jianti/ui/test-utils";

import { GradingPage } from "./GradingPage";
import {
  makeAnswerRow,
  makeAssignment,
  makeItem,
  makeQueue,
  makeReport,
  makeReview,
  makeRow,
} from "./gradingFixtures";
import { sortReportStudents } from "./gradingModel";

// ---------------------------------------------------------------------------
// fetch 打桩：按 `method + pathname` 路由，后注册的覆盖先注册的
// ---------------------------------------------------------------------------

interface FetchCall {
  method: string;
  url: URL;
  body: unknown;
}
type Reply = (call: FetchCall) => Response | Promise<Response>;

let calls: FetchCall[] = [];
let routes: Array<{ method: string; path: string; reply: Reply }> = [];

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function problem(status: number, code: string): Response {
  return jsonResponse({ type: "about:blank", title: code, status, code, detail: "服务端文案", extra: {}, retryable: false }, status);
}

function on(method: string, path: string, reply: Reply): void {
  routes.push({ method, path, reply });
}

function installFetch(): void {
  calls = [];
  routes = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://localhost");
    const method = (init.method ?? "GET").toUpperCase();
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const call: FetchCall = { method, url, body };
    calls.push(call);
    const route = [...routes].reverse().find((candidate) => candidate.method === method && candidate.path === url.pathname);
    if (!route) return Promise.reject(new Error(`用例没打桩这个请求：${method} ${url.pathname}${url.search}`));
    return Promise.resolve(route.reply(call));
  });
}

const callsTo = (method: string, path: string) =>
  calls.filter((call) => call.method === method && call.url.pathname === path);

// ---------------------------------------------------------------------------
// 夹具：三道题（单选 / 解答 / 填空）、三名学生（待复核 / 已复核 / 作答中）
// ---------------------------------------------------------------------------

const ITEMS = [
  makeItem({ questionId: "q-1", position: 1, maxScore: 5 }, { number: "1", type: "single", stem: "选出正确的一项", options: [{ key: "A", content: "is" }, { key: "B", content: "are" }] }),
  makeItem({ questionId: "q-2", position: 2, maxScore: 10 }, { number: "2", type: "answer", stem: "求 $x^2=4$ 的解", answer: "$x=\\pm 2$", tags: ["一元二次方程"] }),
  makeItem({ questionId: "q-3", position: 3, maxScore: 5 }, { number: "3", type: "fill", stem: "填空", answer: "3" }),
];

function rows(over: Partial<Record<string, Partial<SubmissionRow>>> = {}): SubmissionRow[] {
  return [
    makeRow({ id: "s-01", name: "陈思远", status: "ai_graded", pendingCount: 1, lowConfidenceCount: 1, totalScore: 12, ...over["s-01"] }),
    makeRow({ id: "s-02", name: "李佳怡", status: "reviewed", totalScore: 14, ...over["s-02"] }),
    makeRow({ id: "s-03", name: "王浩然", status: "in_progress", submittedAt: null, ...over["s-03"] }),
  ];
}

const Q1: QuestionAnswers = {
  item: ITEMS[0]!,
  answers: [
    makeAnswerRow("s-01", "陈思远", { score: 5, gradedBy: "auto", confirmed: true, needsReview: false }, { choiceKeys: ["A"] }),
    makeAnswerRow("s-02", "李佳怡", { score: 5, gradedBy: "auto", confirmed: true, needsReview: false }, { choiceKeys: ["A"] }),
  ],
};

function q2(
  s1: Parameters<typeof makeAnswerRow>[2] = {
    score: 7, gradedBy: "ai", confirmed: false, aiScore: 7, aiComment: "要点齐全；最后一步符号错误。",
    aiKeyPoints: [{ point: "列出方程", earned: true }, { point: "两个解都写出", earned: false }],
    aiConfidence: 0.52, lowConfidence: true, needsReview: true,
  },
): QuestionAnswers {
  return {
    item: ITEMS[1]!,
    answers: [
      makeAnswerRow("s-01", "陈思远", s1, { text: "$x=2$", images: [{ key: "k-1", url: "https://minio.test/a.jpg" }] }),
      makeAnswerRow("s-02", "李佳怡", {
        score: 9, gradedBy: "ai", confirmed: true, aiScore: 9, aiComment: "完整。", aiConfidence: 0.93, needsReview: false,
      }, { text: "$x=\\pm 2$" }),
    ],
  };
}

const Q3: QuestionAnswers = {
  item: ITEMS[2]!,
  answers: [
    makeAnswerRow("s-01", "陈思远", { score: 5, gradedBy: "auto", confirmed: true, needsReview: false }, { text: "3" }),
    makeAnswerRow("s-02", "李佳怡", { score: 5, gradedBy: "auto", confirmed: true, needsReview: false }, { text: "3" }),
  ],
};

function report(over: Partial<AssignmentReport> = {}): AssignmentReport {
  return makeReport({
    classAverageRate: 0.65,
    questions: [
      { questionId: "q-1", position: 1, earned: 10, maximum: 10, rate: 1 },
      { questionId: "q-2", position: 2, earned: 9, maximum: 20, rate: 0.45 },
      { questionId: "q-3", position: 3, earned: 0, maximum: 0, rate: null },
    ],
    students: [
      { studentId: "stu-z", name: "张伟", earned: 16, maximum: 20, rate: 0.8 },
      { studentId: "stu-c", name: "陈思远", earned: 12, maximum: 20, rate: 0.6 },
      { studentId: "stu-l", name: "李娜", earned: 16, maximum: 20, rate: 0.8 },
    ],
    tags: [
      { tag: "一元二次方程", earned: 9, maximum: 20, rate: 0.45 },
      { tag: "填空专练", earned: 0, maximum: 0, rate: null },
    ],
    weakQuestionIds: ["q-2"],
    ...over,
  });
}

function installDefaults(): void {
  on("GET", "/api/assignments/a-1", () => jsonResponse(makeAssignment({ items: ITEMS })));
  on("GET", "/api/assignments/a-1/submissions", () => jsonResponse(rows()));
  on("GET", "/api/assignments/a-1/report", () => jsonResponse(report()));
  on("GET", "/api/queue/grading", () => jsonResponse(makeQueue()));
  on("GET", "/api/assignments/a-1/questions/q-1/answers", () => jsonResponse(Q1));
  on("GET", "/api/assignments/a-1/questions/q-2/answers", () => jsonResponse(q2()));
  on("GET", "/api/assignments/a-1/questions/q-3/answers", () => jsonResponse(Q3));
}

// ---------------------------------------------------------------------------
// 挂载
// ---------------------------------------------------------------------------

let mounted: UiMounted;
let client: QueryClient;
let currentPath = "";
let currentSearch = "";

function LocationProbe(): null {
  const location = useLocation();
  currentPath = location.pathname;
  currentSearch = location.search;
  return null;
}

function Harness({ entry }: { entry: string }): ReactElement {
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/assignments/:assignmentId" element={<GradingPage />} />
          <Route path="/bank" element={<p className="bank-probe">题库</p>} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const q = <T extends Element = HTMLElement>(selector: string) => mounted.container.querySelector<T>(selector);
const qa = <T extends Element = HTMLElement>(selector: string) => [...mounted.container.querySelectorAll<T>(selector)];

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
  throw new Error(`等待超时：${label}`);
}

async function renderPage(entry = "/assignments/a-1"): Promise<void> {
  await mounted.render(<Harness entry={entry} />);
  await waitFor(() => q(".grading-tabs") !== null, "批改台挂载");
}

function tab(label: string): HTMLButtonElement {
  const hit = qa<HTMLButtonElement>('.grading-tabs [role="tab"]').find((button) => button.textContent?.includes(label));
  if (!hit) throw new Error(`没有页签「${label}」`);
  return hit;
}

function button(root: ParentNode, text: string): HTMLButtonElement {
  const hit = [...root.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent?.includes(text));
  if (!hit) throw new Error(`没有按钮「${text}」`);
  return hit;
}

const card = (key: string) => q(`.grading-answer-card[data-card-key="${key}"]`);
const railItem = (questionId: string) => q(`.grading-rail-item[data-question-id="${questionId}"]`);
const scoreBtn = (panel: Element, value: number) => panel.querySelector<HTMLButtonElement>(`.grading-score-btn[data-score="${value}"]`);
const halfBtn = (panel: Element) => panel.querySelector<HTMLButtonElement>('[data-action="half"]');
const objectiveToggle = () => q<HTMLButtonElement>('.grading-rail-group[data-group="objective"]');

async function expandObjectiveGroup(): Promise<void> {
  await waitFor(() => objectiveToggle() !== null, "客观题组");
  if (objectiveToggle()!.getAttribute("aria-expanded") !== "true") await clickEl(objectiveToggle());
  await flushMotion();
}

async function openQuestion(questionId: string): Promise<void> {
  await waitFor(() => railItem(questionId) !== null, "题目列表");
  await clickEl(railItem(questionId));
  await waitFor(() => card("s-01") !== null && card("s-01")!.closest(".grading-question-view") !== null, `第 ${questionId} 题作答`);
}

/** 可见文字 + aria-label + title 里都不出现「AI」（09b 增补，09c 审计第 3 条）。 */
function expectNoAiText(): void {
  const root = document.body;
  expect(root.textContent ?? "").not.toMatch(/AI/);
  for (const element of root.querySelectorAll("[aria-label],[title]")) {
    expect(element.getAttribute("aria-label") ?? "").not.toMatch(/AI/);
    expect(element.getAttribute("title") ?? "").not.toMatch(/AI/);
  }
}

beforeEach(() => {
  mounted = createUiMount();
  client = createQueryClient();
  currentPath = "";
  currentSearch = "";
  installFetch();
  installDefaults();
});

afterEach(async () => {
  await mounted.unmount();
  client.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

// ---------------------------------------------------------------------------

describe("GradingPage · 页头与视图切换", () => {
  it("页头：标题、状态、班级、已提交数；默认是「按题目批改」，可切到按学生与报表，页签写进 URL", async () => {
    await renderPage();
    await waitFor(() => q(".grading-publish-plan")?.textContent === "将发布 1 份 · 跳过 1 份", "发布预估");
    expect(q(".grading-header h1")?.textContent).toBe("英语单元测试");
    expect(q("[data-assignment-status]")?.textContent).toBe("进行中");
    expect(q(".grading-summary")?.textContent).toContain("九年级(2)班");
    expect(q(".grading-summary")?.textContent).toContain("已提交 2 / 3");

    expect(tab("按题目批改").getAttribute("aria-selected")).toBe("true");
    expect(q(".grading-question-view")).not.toBeNull();

    await clickEl(tab("按学生批改"));
    expect(q(".grading-student-view")).not.toBeNull();
    expect(q(".grading-question-view")).toBeNull();
    expect(new URLSearchParams(currentSearch).get("view")).toBe("students");

    await clickEl(tab("报表"));
    await waitFor(() => q('[data-testid="grading-report"]') !== null, "报表");
    expect(new URLSearchParams(currentSearch).get("view")).toBe("report");

    await clickEl(tab("按题目批改"));
    expect(q(".grading-question-view")).not.toBeNull();
    expect(new URLSearchParams(currentSearch).get("view")).toBeNull();
  });

  it("三个视图的整页文字（含 aria-label / title）都不出现「AI」", async () => {
    await renderPage();
    await openQuestion("q-2");
    expectNoAiText();
    await clickEl(tab("按学生批改"));
    on("GET", "/api/submissions/s-01", () => jsonResponse(makeReview({ id: "s-01", items: [{ ...ITEMS[1]!, answer: q2().answers[0]!.answer, score: q2().answers[0]!.score }] })));
    await waitFor(() => q(".grading-student-view .grading-answer-card") !== null, "整卷");
    expectNoAiText();
    await clickEl(tab("报表"));
    await waitFor(() => q('[data-testid="grading-report"]') !== null, "报表");
    expectNoAiText();
  });
});

describe("GradingPage · 按题目批改", () => {
  it("左栏：有待复核的题号是朱红红圈，其余中性；逐题显示待复核 / 已确认数与得分率（薄弱题红字）", async () => {
    await renderPage();
    await waitFor(() => railItem("q-2")?.querySelector("small")?.textContent === "待复核 1 · 已确认 1", "q-2 计数");
    expect(railItem("q-2")!.querySelector(".q-no")!.classList.contains("is-attention")).toBe(true);
    // 单选题 q-1 在默认折叠的「客观题 · 已自动判分」组里，展开后再看。
    await expandObjectiveGroup();
    expect(railItem("q-1")!.querySelector(".q-no")!.classList.contains("is-attention")).toBe(false);
    expect(railItem("q-1")!.querySelector("small")?.textContent).toBe("已确认 2");
    expect(railItem("q-2")!.querySelector(".grading-rail-rate")?.classList.contains("is-weak")).toBe(true);
    expect(railItem("q-2")!.querySelector(".grading-rail-rate")?.textContent).toBe("45%");
    // rate = null 的题不显示 0%、也不标红。
    expect(railItem("q-3")!.querySelector(".grading-rail-rate")?.textContent).toBe("—");
    expect(railItem("q-3")!.querySelector(".grading-rail-rate")?.classList.contains("is-weak")).toBe(false);
  });

  it("低置信度的待复核作答：分数红圈 +「置信度低」红标签；已确认的没有红圈；显示评语、要点勾选、作答文字与照片", async () => {
    await renderPage();
    await openQuestion("q-2");
    const low = card("s-01")!;
    expect(low.classList.contains("is-attention")).toBe(true);
    expect(low.querySelector(".grading-score-value")!.classList.contains("is-attention")).toBe(true);
    const lowTag = low.querySelector(".grading-low-confidence")!;
    expect(lowTag.textContent).toBe("置信度低");
    expect(lowTag.classList.contains("attention")).toBe(true);
    expect(low.querySelector(".grading-ai-line")?.textContent).toBe("自动给分 7 分");
    expect(low.querySelector(".grading-ai-comment")?.textContent).toContain("要点齐全");
    const points = [...low.querySelectorAll(".grading-key-points li")].map((li) => [li.textContent, li.getAttribute("data-earned")]);
    expect(points).toEqual([["列出方程", "true"], ["两个解都写出", "false"]]);
    expect(low.querySelector(".grading-answer-text .math-inline")).not.toBeNull();

    const ok = card("s-02")!;
    expect(ok.classList.contains("is-attention")).toBe(false);
    expect(ok.querySelector(".grading-score-value")!.classList.contains("is-attention")).toBe(false);

    // 照片可放大
    await clickEl(low.querySelector(".grading-answer-thumb"));
    await flushMotion();
    expect(document.body.querySelector<HTMLImageElement>(".grading-zoom-image")?.getAttribute("src")).toBe("https://minio.test/a.jpg");
  });

  it("采纳：POST 单题 adopt（手传的 assignmentId 让按题目视图重取），重取后红圈消失", async () => {
    let adopted = false;
    on("POST", "/api/submissions/s-01/scores/q-2/adopt", () => {
      adopted = true;
      return jsonResponse({});
    });
    on("GET", "/api/assignments/a-1/questions/q-2/answers", () =>
      jsonResponse(adopted ? q2({ score: 7, gradedBy: "ai", confirmed: true, aiScore: 7, aiConfidence: 0.52, lowConfidence: true, needsReview: false }) : q2()),
    );
    await renderPage();
    await openQuestion("q-2");
    await clickEl(card("s-01")!.querySelector('[data-action="adopt"]'));
    await waitFor(() => card("s-01")?.classList.contains("is-attention") === false, "采纳后重取");
    expect(callsTo("POST", "/api/submissions/s-01/scores/q-2/adopt")).toHaveLength(1);
    expect(card("s-01")!.querySelector(".grading-score-value")!.classList.contains("is-attention")).toBe(false);
    // 已确认后「置信度低」退成中性标签，「采纳」不可再点。
    expect(card("s-01")!.querySelector(".grading-low-confidence")!.classList.contains("attention")).toBe(false);
    expect(card("s-01")!.querySelector<HTMLButtonElement>('[data-action="adopt"]')!.disabled).toBe(true);
    // M2：动了分数也要重取报表与提交列表。
    expect(callsTo("GET", "/api/assignments/a-1/report").length).toBeGreaterThanOrEqual(2);
    expect(callsTo("GET", "/api/assignments/a-1/submissions").length).toBeGreaterThanOrEqual(2);
  });

  it("改分：点分数按钮即 PUT {score, comment}；改分后仍显示「自动给分 7 分」原始分", async () => {
    let changed = false;
    on("PUT", "/api/submissions/s-01/scores/q-2", () => {
      changed = true;
      return jsonResponse({});
    });
    on("GET", "/api/assignments/a-1/questions/q-2/answers", () =>
      jsonResponse(
        changed
          ? q2({ score: 6, gradedBy: "teacher", confirmed: true, aiScore: 7, aiComment: "要点齐全；最后一步符号错误。", aiConfidence: 0.52, lowConfidence: true, needsReview: false, comment: "符号再检查" })
          : q2(),
      ),
    );
    await renderPage();
    await openQuestion("q-2");
    const panel = card("s-01")!;
    await typeValue(panel.querySelector('input[aria-label="本题评语"]'), "符号再检查");
    await clickEl(scoreBtn(panel, 6));
    await waitFor(() => card("s-01")?.querySelector(".grading-score-value")?.textContent === "6", "改分后重取");
    expect(callsTo("PUT", "/api/submissions/s-01/scores/q-2")).toHaveLength(1);
    expect(callsTo("PUT", "/api/submissions/s-01/scores/q-2")[0]!.body).toEqual({ score: 6, comment: "符号再检查" });
    expect(scoreBtn(card("s-01")!, 6)!.getAttribute("aria-pressed")).toBe("true");
    expect(card("s-01")!.querySelector(".grading-ai-line")?.textContent).toBe("自动给分 7 分");
    expect(card("s-01")!.querySelector(".grading-score-state")?.textContent).toBe("已改分");
  });

  it("不合法的分数选不出来（超满分 / 不是 0.5 的倍数）：按钮只有 0～满分，开半分时满分按钮禁用，不发请求", async () => {
    await renderPage();
    await openQuestion("q-2");
    const panel = card("s-01")!;
    const values = [...panel.querySelectorAll(".grading-score-btn[data-score]")].map((button) => button.getAttribute("data-score"));
    expect(values).toEqual(["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]);
    expect(panel.querySelector('input[aria-label="改分"]')).toBeNull();
    // 半分只能叠在整数上：当前 7 → 7.5（服务端拒绝时开关回滚到服务端值）。
    on("PUT", "/api/submissions/s-01/scores/q-2", () => problem(409, "assignment_closed"));
    await clickEl(halfBtn(panel));
    await waitFor(() => card("s-01")?.querySelector('[role="alert"]') !== null, "请求失败");
    expect(callsTo("PUT", "/api/submissions/s-01/scores/q-2").map((call) => (call.body as { score: number }).score)).toEqual([7.5]);
    expect(halfBtn(card("s-01")!)!.getAttribute("aria-pressed")).toBe("false");
    expect(scoreBtn(card("s-01")!, 7)!.getAttribute("aria-pressed")).toBe("true");
  });

  it("作业关闭后改分 → 409 assignment_closed：按 code 给出可读提示", async () => {
    on("PUT", "/api/submissions/s-01/scores/q-2", () => problem(409, "assignment_closed"));
    await renderPage();
    await openQuestion("q-2");
    await clickEl(scoreBtn(card("s-01")!, 6));
    await waitFor(() => card("s-01")?.querySelector('[role="alert"]') !== null, "错误提示");
    expect(card("s-01")!.querySelector('[role="alert"]')?.textContent).toBe("作业已关闭，不能再改分、采纳或写评语");
    // 失败回滚：高亮回到服务端的 7 分。
    expect(scoreBtn(card("s-01")!, 7)!.getAttribute("aria-pressed")).toBe("true");
    expect(scoreBtn(card("s-01")!, 6)!.getAttribute("aria-pressed")).toBe("false");
    expect(card("s-01")!.querySelector(".grading-score-value")?.textContent).toBe("7");
  });

  it("整题一键采纳：按钮显示可采纳数，POST 整题 adopt", async () => {
    on("POST", "/api/assignments/a-1/questions/q-2/adopt", () => jsonResponse({ adopted: 1 }));
    await renderPage();
    await openQuestion("q-2");
    const adopt = q<HTMLButtonElement>('[data-action="adopt-question"]')!;
    expect(adopt.textContent).toBe("整题一键采纳（1）");
    await clickEl(adopt);
    await waitFor(() => callsTo("POST", "/api/assignments/a-1/questions/q-2/adopt").length === 1, "整题采纳");
  });

  it("筛选「待复核」只剩需要老师处理的作答", async () => {
    await renderPage();
    await openQuestion("q-2");
    const pendingTab = [...q(".grading-main-head")!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("待复核"))!;
    await clickEl(pendingTab);
    expect(qa(".grading-answer-card").map((element) => element.getAttribute("data-card-key"))).toEqual(["s-01"]);
  });

  it("键盘：J/K 上下一份，Enter 采纳当前这一份；输入框里的 J 与 Enter 不拦", async () => {
    // 让第二份也可采纳，看 Enter 落在谁身上。
    on("GET", "/api/assignments/a-1/questions/q-2/answers", () =>
      jsonResponse({
        ...q2(),
        answers: [
          q2().answers[0]!,
          makeAnswerRow("s-02", "李佳怡", { score: 9, gradedBy: "ai", confirmed: false, aiScore: 9, needsReview: true }),
        ],
      }),
    );
    on("POST", "/api/submissions/s-02/scores/q-2/adopt", () => jsonResponse({}));
    on("POST", "/api/submissions/s-01/scores/q-2/adopt", () => jsonResponse({}));
    await renderPage();
    await openQuestion("q-2");
    // openQuestion 的点击会让焦点留在左栏按钮上；键盘事件从 body 发出。
    expect(card("s-01")!.getAttribute("data-active")).toBe("true");
    await keyOn(document.body, "j");
    expect(card("s-02")!.getAttribute("data-active")).toBe("true");
    await keyOn(document.body, "J");
    expect(card("s-02")!.getAttribute("data-active")).toBe("true"); // 到头不回绕
    await keyOn(document.body, "k");
    expect(card("s-01")!.getAttribute("data-active")).toBe("true");
    await keyOn(document.body, "j");
    await keyOn(document.body, "Enter");
    await waitFor(() => callsTo("POST", "/api/submissions/s-02/scores/q-2/adopt").length === 1, "Enter 采纳");
    expect(callsTo("POST", "/api/submissions/s-01/scores/q-2/adopt")).toHaveLength(0);

    // 输入框里：J 不切换、Enter 不采纳。
    const input = card("s-02")!.querySelector<HTMLInputElement>('input[aria-label="本题评语"]')!;
    await keyOn(input, "j");
    expect(card("s-02")!.getAttribute("data-active")).toBe("true");
    await keyOn(input, "Enter");
    expect(callsTo("POST", "/api/submissions/s-02/scores/q-2/adopt")).toHaveLength(1);
  });
});

describe("GradingPage · 顶部动作与提示", () => {
  it("批量发布：显示将发布 / 跳过数；确认后 POST publish 并提示结果", async () => {
    on("POST", "/api/assignments/a-1/publish", () => jsonResponse({ published: 1, skipped: [{ submissionId: "s-01", reason: "not_reviewed" }] }));
    await renderPage();
    await waitFor(() => q(".grading-publish-plan")?.textContent === "将发布 1 份 · 跳过 1 份", "发布预估");
    const publish = q<HTMLButtonElement>('[data-action="publish"]')!;
    expect(publish.disabled).toBe(false);
    await clickEl(publish);
    await flushMotion();
    await confirmIn("批量发布成绩");
    await waitFor(() => callsTo("POST", "/api/assignments/a-1/publish").length === 1, "发布请求");
    await waitFor(() => (document.body.textContent ?? "").includes("已发布 1 份，跳过 1 份未复核"), "发布结果提示");
  });

  it("没有 reviewed 时「批量发布」禁用", async () => {
    on("GET", "/api/assignments/a-1/submissions", () => jsonResponse(rows({ "s-02": { status: "ai_graded", pendingCount: 1 } })));
    await renderPage();
    await waitFor(() => q(".grading-publish-plan")?.textContent === "将发布 0 份 · 跳过 2 份", "发布预估");
    expect(q<HTMLButtonElement>('[data-action="publish"]')!.disabled).toBe(true);
  });

  it("作业关闭后「批量发布」不因关闭而禁用（R13），并有中性提示", async () => {
    on("GET", "/api/assignments/a-1", () => jsonResponse(makeAssignment({ items: ITEMS, status: "closed" })));
    await renderPage();
    await waitFor(() => q(".grading-publish-plan")?.textContent === "将发布 1 份 · 跳过 1 份", "发布预估");
    expect(q("[data-assignment-status]")?.textContent).toBe("已关闭");
    expect(q<HTMLButtonElement>('[data-action="publish"]')!.disabled).toBe(false);
    expect(q('[data-notice="closed"]')?.textContent).toContain("已复核的提交仍可发布");
  });

  it("批改队列按租户暂停：琥珀提示 +「恢复」→ POST resume 后重取队列、提示消失", async () => {
    let resumed = false;
    on("GET", "/api/queue/grading", () => jsonResponse(makeQueue({ paused: !resumed, pauseReason: "circuit_open", failed: 3 })));
    on("POST", "/api/queue/grading/resume", () => {
      resumed = true;
      return jsonResponse(makeQueue());
    });
    await renderPage();
    await waitFor(() => q('[data-notice="queue-paused"]') !== null, "暂停提示");
    expect(q('[data-notice="queue-paused"]')!.classList.contains("grading-notice")).toBe(true);
    await clickEl(button(q('[data-notice="queue-paused"]')!, "恢复"));
    await waitFor(() => q('[data-notice="queue-paused"]') === null, "恢复后提示消失");
    expect(callsTo("POST", "/api/queue/grading/resume")).toHaveLength(1);
  });

  it("自动给分失败：提示 +「重新自动给分」→ 逐份 POST retry，并重取批改队列（M2）", async () => {
    on("GET", "/api/assignments/a-1/submissions", () => jsonResponse(rows({ "s-01": { gradingFailed: true } })));
    on("POST", "/api/submissions/s-01/grading/retry", () => jsonResponse({ queued: true }, 202));
    await renderPage();
    await waitFor(() => q('[data-notice="grading-failed"]') !== null, "失败提示");
    expect(q('[data-notice="grading-failed"]')!.textContent).toContain("1 份提交自动给分失败");
    const queueBefore = callsTo("GET", "/api/queue/grading").length;
    await clickEl(button(q('[data-notice="grading-failed"]')!, "重新自动给分"));
    await waitFor(() => callsTo("POST", "/api/submissions/s-01/grading/retry").length === 1, "重试请求");
    await waitFor(() => callsTo("GET", "/api/queue/grading").length > queueBefore, "队列重取");
  });

  it("已复核 / 已发布的失败提交不再提示「自动给分失败」、不给「重新自动给分」（后端只允许 ai_graded 重试）", async () => {
    on("GET", "/api/assignments/a-1/submissions", () =>
      jsonResponse([
        makeRow({ id: "s-01", name: "陈思远", status: "published", gradingFailed: true, totalScore: 12 }),
        makeRow({ id: "s-02", name: "李佳怡", status: "reviewed", gradingFailed: true, totalScore: 14 }),
      ]),
    );
    on("GET", "/api/submissions/s-02", () =>
      jsonResponse(
        makeReview({
          id: "s-02",
          status: "reviewed",
          student: { id: "stu-s-02", name: "李佳怡", studentNo: "0902" },
          grading: { status: "failed", error: null, errorCode: null },
          items: [{ ...ITEMS[1]!, answer: q2().answers[1]!.answer, score: q2().answers[1]!.score }],
        }),
      ),
    );
    await renderPage();
    await waitFor(() => q(".grading-publish-plan")?.textContent === "将发布 1 份 · 跳过 0 份", "提交列表");
    expect(q('[data-notice="grading-failed"]')).toBeNull();

    await clickEl(tab("按学生批改"));
    await clickEl(q('.grading-rail-item[data-submission-id="s-02"]'));
    await waitFor(() => q(".grading-student-view .grading-answer-card") !== null, "整卷");
    expect(q('[data-action="retry-grading"]')).toBeNull();
    expect(q('.grading-rail-item[data-submission-id="s-02"]')!.textContent).not.toContain("自动给分失败");
    expect(q('.grading-rail-item[data-submission-id="s-01"]')!.textContent).not.toContain("自动给分失败");
    expect(q('[data-notice="grading-failed"]')).toBeNull();
    expect(callsTo("POST", "/api/submissions/s-02/grading/retry")).toHaveLength(0);
  });

  it("仍处于 ai_graded 的失败提交：按学生视图逐行标「自动给分失败」并给「重新自动给分」", async () => {
    on("GET", "/api/assignments/a-1/submissions", () => jsonResponse(rows({ "s-01": { gradingFailed: true } })));
    on("GET", "/api/submissions/s-01", () =>
      jsonResponse(makeReview({ id: "s-01", items: [{ ...ITEMS[1]!, answer: q2().answers[0]!.answer, score: q2().answers[0]!.score }] })),
    );
    on("POST", "/api/submissions/s-01/grading/retry", () => jsonResponse({ queued: true }, 202));
    await renderPage("/assignments/a-1?view=students&student=s-01");
    await waitFor(() => q('[data-action="retry-grading"]') !== null, "逐行重试");
    expect(q('.grading-rail-item[data-submission-id="s-01"]')!.textContent).toContain("自动给分失败");
    await clickEl(q('[data-action="retry-grading"]'));
    await waitFor(() => callsTo("POST", "/api/submissions/s-01/grading/retry").length === 1, "重试请求");
  });

  it("驳回全部自动给分：确认框（危险）→ 对每份待复核的提交 POST reject-ai", async () => {
    on("POST", "/api/submissions/s-01/reject-ai", () => jsonResponse({ rejected: 1 }));
    await renderPage();
    await waitFor(() => q<HTMLButtonElement>('[data-action="reject-all"]')?.disabled === false, "驳回可用");
    await clickEl(q('[data-action="reject-all"]'));
    await flushMotion();
    await confirmIn("驳回全部自动给分");
    await waitFor(() => callsTo("POST", "/api/submissions/s-01/reject-ai").length === 1, "驳回请求");
    expect(callsTo("POST", "/api/submissions/s-02/reject-ai")).toHaveLength(0);
  });
});

describe("GradingPage · 按学生批改", () => {
  it("学生列表：状态、总分、待复核红圈；整卷逐题同一给分栏；保存整卷评语 PATCH", async () => {
    on("GET", "/api/submissions/s-01", () =>
      jsonResponse(
        makeReview({
          id: "s-01",
          totalScore: 12,
          items: [
            { ...ITEMS[0]!, answer: Q1.answers[0]!.answer, score: Q1.answers[0]!.score },
            { ...ITEMS[1]!, answer: q2().answers[0]!.answer, score: q2().answers[0]!.score },
          ],
        }),
      ),
    );
    on("PATCH", "/api/submissions/s-01", () => jsonResponse(makeReview({ id: "s-01", teacherComment: "继续加油" })));
    await renderPage("/assignments/a-1?view=students");
    await waitFor(() => q(".grading-student-view .grading-answer-card") !== null, "整卷");
    const first = q('.grading-rail-item[data-submission-id="s-01"]')!;
    expect(first.querySelector(".grading-pending-count")!.classList.contains("is-attention")).toBe(true);
    expect(first.textContent).toContain("待复核");
    expect(first.querySelector(".grading-rail-rate")?.textContent).toBe("12");
    expect(q('.grading-rail-item[data-submission-id="s-02"] .grading-pending-count')!.classList.contains("is-attention")).toBe(false);

    // 单选题 q-1 已自动判分，折在「客观题 · 已自动判分」组里，默认收起。
    expect(qa(".grading-student-view .grading-answer-card")).toHaveLength(1);
    expect(card("q-2")!.querySelector(".grading-low-confidence")).not.toBeNull();
    const group = q<HTMLButtonElement>('.grading-objective-toggle[data-group="objective"]')!;
    expect(group.getAttribute("aria-expanded")).toBe("false");
    expect(group.textContent).toContain("1 题 · 得分 5 / 5");
    await clickEl(group);
    await flushMotion();
    expect(qa(".grading-student-view .grading-answer-card")).toHaveLength(2);
    expect(card("q-1")!.querySelector('.grading-score[data-readonly="true"]')).not.toBeNull();
    expect(card("q-1")!.textContent).toContain("自动判分 5 分");

    await typeValue(q("#grading-paper-comment"), "继续加油");
    await clickEl(q('[data-action="save-comment"]'));
    await waitFor(() => callsTo("PATCH", "/api/submissions/s-01").length === 1, "评语请求");
    expect(callsTo("PATCH", "/api/submissions/s-01")[0]!.body).toEqual({ teacherComment: "继续加油" });
  });
});

describe("GradingPage · 报表", () => {
  it("班级平均、每生（同分按 zh-CN 拼音排序）、每题、每知识点；rate=null 显示「暂无数据」且不标红；薄弱题红圈", async () => {
    await renderPage("/assignments/a-1?view=report");
    await waitFor(() => q('[data-testid="grading-report"]') !== null, "报表");
    expect(q(".grading-report-summary .grading-stat-number")?.textContent).toBe("65%");
    expect(q(".grading-report-summary .grading-stat-number")!.classList.contains("is-weak")).toBe(true);

    // 张（U+5F20）码位在李（U+674E）之前；zh-CN 拼音 li < zhang，所以同分 80% 时李娜在前。
    const names = qa(".grading-student-name").map((cell) => cell.textContent);
    expect(names).toEqual(["李娜", "张伟", "陈思远"]);
    expect(q('tr[data-student-id="stu-c"]')?.getAttribute("data-weak")).toBe("true");
    expect(q('tr[data-student-id="stu-c"] .grading-rate')!.classList.contains("is-weak")).toBe(true);

    const q3 = q('tr[data-question-id="q-3"] .grading-rate')!;
    expect(q3.textContent).toBe("暂无数据");
    expect(q3.classList.contains("is-weak")).toBe(false);
    expect(q('tr[data-question-id="q-2"] .grading-rate')!.classList.contains("is-weak")).toBe(true);
    expect(q('tr[data-tag="填空专练"] .grading-rate')?.textContent).toBe("暂无数据");

    const weak = qa('ul[aria-label="薄弱题"] li');
    expect(weak.map((li) => li.getAttribute("data-question-id"))).toEqual(["q-2"]);
    expect(weak[0]!.querySelector(".q-no.is-attention")?.textContent).toBe("2");
  });

  it("知识点行「去题库找题」→ /bank?tag=…（11 阶段的参数名是 tag）", async () => {
    await renderPage("/assignments/a-1?view=report");
    await waitFor(() => q('tr[data-tag="一元二次方程"] a') !== null, "知识点行");
    const link = q<HTMLAnchorElement>('tr[data-tag="一元二次方程"] a')!;
    expect(link.textContent).toBe("去题库找题");
    expect(link.getAttribute("href")).toBe(`/bank?tag=${encodeURIComponent("一元二次方程")}`);
    await clickEl(link);
    await waitFor(() => currentPath === "/bank", "跳到题库");
    expect(new URLSearchParams(currentSearch).get("tag")).toBe("一元二次方程");
  });

  it("sortReportStudents 用 Intl.Collator(\"zh-CN\")，不是默认码位顺序", () => {
    const sorted = sortReportStudents([
      { studentId: "1", name: "张三", earned: 1, maximum: 2, rate: 0.5 },
      { studentId: "2", name: "李四", earned: 1, maximum: 2, rate: 0.5 },
      { studentId: "3", name: "王五", earned: 2, maximum: 2, rate: 1 },
    ]);
    expect(sorted.map((student) => student.name)).toEqual(["王五", "李四", "张三"]);
  });
});

// ---------------------------------------------------------------------------
// 13 审查修复：I1 选中项不自己跳走、I3 关闭后写入口禁用、M4 采纳不双发、M8 驳回全部中途失败
// ---------------------------------------------------------------------------

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

async function settle(ms = 20): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

const CLOSED_HINT = "作业已关闭，重新开放后才能改分";

describe("GradingPage · 审查修复", () => {
  it("I1：按学生视图默认选中第一名并 replace 进 URL；整卷采纳后排序变化，右侧仍是原学生", async () => {
    let adopted = false;
    on("GET", "/api/assignments/a-1/submissions", () =>
      jsonResponse(
        adopted
          ? rows({ "s-01": { status: "reviewed", pendingCount: 0 }, "s-02": { status: "ai_graded", pendingCount: 1 } })
          : rows({ "s-01": { pendingCount: 2 }, "s-02": { status: "ai_graded", pendingCount: 1 } }),
      ),
    );
    const s1Item = { ...ITEMS[1]!, answer: q2().answers[0]!.answer, score: q2().answers[0]!.score };
    on("GET", "/api/submissions/s-01", () =>
      jsonResponse(
        makeReview({
          id: "s-01",
          items: [adopted ? { ...s1Item, score: { ...s1Item.score, confirmed: true, needsReview: false } } : s1Item],
        }),
      ),
    );
    on("GET", "/api/submissions/s-02", () =>
      jsonResponse(makeReview({ id: "s-02", student: { id: "stu-s-02", name: "李佳怡", studentNo: "0902" } })),
    );
    on("POST", "/api/submissions/s-01/adopt-all", () => {
      adopted = true;
      return jsonResponse({ adopted: 2 });
    });
    await renderPage("/assignments/a-1?view=students");
    await waitFor(() => new URLSearchParams(currentSearch).get("student") === "s-01", "默认选中写进 URL");
    await waitFor(() => q<HTMLButtonElement>('[data-action="adopt-all"]')?.disabled === false, "整卷采纳可用");
    expect(q(".grading-student-view .grading-main-title")?.textContent).toBe("陈思远");

    await clickEl(q('[data-action="adopt-all"]'));
    await waitFor(
      () => qa(".grading-student-view .grading-rail-item")[0]?.getAttribute("data-submission-id") === "s-02",
      "重取后排序变化",
    );
    expect(q(".grading-student-view .grading-main-title")?.textContent).toBe("陈思远");
    expect(q('.grading-rail-item[data-submission-id="s-01"]')?.getAttribute("aria-current")).toBe("true");
    expect(new URLSearchParams(currentSearch).get("student")).toBe("s-01");
    expect(callsTo("GET", "/api/submissions/s-02")).toHaveLength(0);
  });

  it("I3：关闭后按题目视图的改分 / 采纳 / 整题采纳 / 驳回全部 / 重新自动给分禁用并带说明，Enter 不采纳；批量发布仍可用", async () => {
    on("GET", "/api/assignments/a-1", () => jsonResponse(makeAssignment({ items: ITEMS, status: "closed" })));
    on("GET", "/api/assignments/a-1/submissions", () => jsonResponse(rows({ "s-01": { gradingFailed: true } })));
    on("POST", "/api/submissions/s-01/scores/q-2/adopt", () => jsonResponse({}));
    await renderPage();
    await openQuestion("q-2");
    await waitFor(() => q(".grading-publish-plan")?.textContent === "将发布 1 份 · 跳过 1 份", "发布预估");
    await waitFor(() => q('[data-notice="grading-failed"]') !== null, "失败提示");
    const panel = card("s-01")!;
    const locked: Array<HTMLButtonElement | HTMLInputElement> = [
      panel.querySelector<HTMLButtonElement>('[data-action="adopt"]')!,
      ...panel.querySelectorAll<HTMLButtonElement>(".grading-score-btn"),
      panel.querySelector<HTMLInputElement>('input[aria-label="本题评语"]')!,
      q<HTMLButtonElement>('[data-action="adopt-question"]')!,
      q<HTMLButtonElement>('[data-action="reject-all"]')!,
      button(q('[data-notice="grading-failed"]')!, "重新自动给分"),
    ];
    for (const element of locked) {
      expect(element.disabled).toBe(true);
      expect(element.getAttribute("title")).toBe(CLOSED_HINT);
    }
    expect(q<HTMLButtonElement>('[data-action="publish"]')!.disabled).toBe(false);
    expect(q('[data-action="publish"]')!.getAttribute("title")).toBeNull();

    expect(panel.querySelectorAll(".grading-score-btn").length).toBe(12); // 0～10 + 半分
    await keyOn(document.body, "Enter");
    await keyOn(document.body, "6");
    await settle();
    expect(callsTo("POST", "/api/submissions/s-01/scores/q-2/adopt")).toHaveLength(0);
    expect(callsTo("PUT", "/api/submissions/s-01/scores/q-2")).toHaveLength(0);

    // 选择题的只读给分栏：「改分」也禁用并带说明。
    await expandObjectiveGroup();
    await clickEl(railItem("q-1"));
    await waitFor(() => card("s-01")?.querySelector('[data-action="edit-score"]') !== null, "选择题只读");
    const edit = card("s-01")!.querySelector<HTMLButtonElement>('[data-action="edit-score"]')!;
    expect(edit.disabled).toBe(true);
    expect(edit.getAttribute("title")).toBe(CLOSED_HINT);
  });

  it("I3：关闭后按学生视图的整卷采纳、整卷评语、逐题采纳禁用，Enter 不采纳", async () => {
    on("GET", "/api/assignments/a-1", () => jsonResponse(makeAssignment({ items: ITEMS, status: "closed" })));
    on("GET", "/api/submissions/s-01", () =>
      jsonResponse(
        makeReview({ id: "s-01", items: [{ ...ITEMS[1]!, answer: q2().answers[0]!.answer, score: q2().answers[0]!.score }] }),
      ),
    );
    on("POST", "/api/submissions/s-01/scores/q-2/adopt", () => jsonResponse({}));
    await renderPage("/assignments/a-1?view=students&student=s-01");
    await waitFor(() => q(".grading-student-view .grading-answer-card") !== null, "整卷");
    const selectors = [
      '[data-action="adopt-all"]',
      '[data-action="save-comment"]',
      "#grading-paper-comment",
      '.grading-student-view [data-action="adopt"]',
    ];
    for (const selector of selectors) {
      const element = q<HTMLButtonElement>(selector)!;
      expect(element.disabled).toBe(true);
      expect(element.getAttribute("title")).toBe(CLOSED_HINT);
    }
    await keyOn(document.body, "Enter");
    await settle();
    expect(callsTo("POST", "/api/submissions/s-01/scores/q-2/adopt")).toHaveLength(0);
  });

  it("M4：连按两次 Enter 只发一次采纳请求——进行中持续到失效重取回来", async () => {
    let adopted = false;
    const refetch = deferred<void>();
    on("POST", "/api/submissions/s-01/scores/q-2/adopt", () => {
      adopted = true;
      return jsonResponse({});
    });
    on("GET", "/api/assignments/a-1/questions/q-2/answers", async () => {
      if (!adopted) return jsonResponse(q2());
      await refetch.promise;
      return jsonResponse(q2({ score: 7, gradedBy: "ai", confirmed: true, aiScore: 7, needsReview: false }));
    });
    await renderPage();
    await openQuestion("q-2");
    expect(card("s-01")!.getAttribute("data-active")).toBe("true");
    await keyOn(document.body, "Enter");
    await waitFor(() => callsTo("POST", "/api/submissions/s-01/scores/q-2/adopt").length === 1, "第一次采纳");
    // 采纳请求已回、按题目的重取还挂着：再按一次 Enter 不该再发。
    await waitFor(() => callsTo("GET", "/api/assignments/a-1/questions/q-2/answers").length >= 2, "重取已发出");
    await settle();
    expect(card("s-01")!.querySelector<HTMLButtonElement>('[data-action="adopt"]')!.disabled).toBe(true);
    await keyOn(document.body, "Enter");
    await settle();
    expect(callsTo("POST", "/api/submissions/s-01/scores/q-2/adopt")).toHaveLength(1);
    await act(async () => {
      refetch.resolve();
    });
    await waitFor(() => card("s-01")?.classList.contains("is-attention") === false, "重取完成");
    expect(callsTo("POST", "/api/submissions/s-01/scores/q-2/adopt")).toHaveLength(1);
    expect(card("s-01")!.querySelector('[role="alert"]')).toBeNull();
  });

  it("M8：驳回全部中途失败——行内提示已驳回几份、失败在哪一份，并重取提交列表", async () => {
    on("GET", "/api/assignments/a-1/submissions", () =>
      jsonResponse([
        ...rows(),
        makeRow({ id: "s-04", name: "赵子涵", status: "ai_graded", pendingCount: 1 }),
        makeRow({ id: "s-05", name: "孙悦", status: "ai_graded", pendingCount: 1 }),
      ]),
    );
    on("POST", "/api/submissions/s-01/reject-ai", () => jsonResponse({ rejected: 1 }));
    on("POST", "/api/submissions/s-04/reject-ai", () => problem(500, "internal_error"));
    on("POST", "/api/submissions/s-05/reject-ai", () => jsonResponse({ rejected: 1 }));
    await renderPage();
    await waitFor(() => q<HTMLButtonElement>('[data-action="reject-all"]')?.disabled === false, "驳回可用");
    await clickEl(q('[data-action="reject-all"]'));
    await flushMotion();
    const listBefore = callsTo("GET", "/api/assignments/a-1/submissions").length;
    await confirmIn("驳回全部自动给分");
    await waitFor(() => q('.grading-notices [role="alert"]') !== null, "行内错误");
    const text = q('.grading-notices [role="alert"]')!.textContent ?? "";
    expect(text).toContain("已驳回 1 份");
    expect(text).toContain("第 2 份（赵子涵）驳回失败");
    expect(text).toContain("其余 1 份未处理");
    expect(callsTo("POST", "/api/submissions/s-01/reject-ai")).toHaveLength(1);
    expect(callsTo("POST", "/api/submissions/s-04/reject-ai")).toHaveLength(1);
    expect(callsTo("POST", "/api/submissions/s-05/reject-ai")).toHaveLength(0);
    await waitFor(() => callsTo("GET", "/api/assignments/a-1/submissions").length > listBefore, "失效后重取");
  });
});

// ---------------------------------------------------------------------------
// 追加需求：客观题折叠、分数按钮排、数字键打分
// ---------------------------------------------------------------------------

/** 按题目视图 q-2 的服务端：记住最后一次 PUT 的分数，重取时返回它（老师改分）。 */
function trackQ2Scores(): { puts: () => number[] } {
  let last: number | null = null;
  on("PUT", "/api/submissions/s-01/scores/q-2", (call) => {
    last = (call.body as { score: number }).score;
    return jsonResponse({});
  });
  on("GET", "/api/assignments/a-1/questions/q-2/answers", () =>
    jsonResponse(
      last === null
        ? q2()
        : q2({ score: last, gradedBy: "teacher", confirmed: true, aiScore: 7, aiConfidence: 0.52, lowConfidence: true, needsReview: false }),
    ),
  );
  return { puts: () => callsTo("PUT", "/api/submissions/s-01/scores/q-2").map((call) => (call.body as { score: number }).score) };
}

async function idle(key = "s-01"): Promise<void> {
  await waitFor(() => card(key) !== null && scoreBtn(card(key)!, 0)?.disabled === false, "请求结束");
}

describe("GradingPage · 客观题默认收起", () => {
  it("左栏两组：「需要批改」在上；「客观题 · 已自动判分」默认折叠，组头显示题数与平均得分率，点开才列出；默认选中第一道需批改题并 replace 进 URL", async () => {
    await renderPage();
    await waitFor(() => railItem("q-2") !== null && railItem("q-3") !== null, "需要批改组");
    const head = q('.grading-rail-group-head[data-group="grading"]')!;
    expect(head.textContent).toContain("需要批改");
    expect(head.textContent).toContain("2 题");
    expect(railItem("q-1")).toBeNull();
    const toggle = objectiveToggle()!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("客观题 · 已自动判分");
    expect(toggle.textContent).toContain("1 题 · 平均得分率 100%");

    // 默认选中第一道需批改的题（q-2，不是第一题 q-1）。
    expect(railItem("q-2")!.getAttribute("aria-current")).toBe("true");
    expect(q(".grading-main-title")?.textContent).toContain("第 2 题");
    await waitFor(() => new URLSearchParams(currentSearch).get("question") === "q-2", "默认选中写进 URL");

    await clickEl(toggle);
    await flushMotion();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(railItem("q-1")).not.toBeNull();
    await clickEl(toggle);
    await flushMotion();
    expect(railItem("q-1")).toBeNull();
  });

  it("没有需要批改的题时默认选中第一题；深链到客观题时折叠组自动展开", async () => {
    on("GET", "/api/assignments/a-1", () => jsonResponse(makeAssignment({ items: [ITEMS[0]!] })));
    await renderPage();
    await waitFor(() => card("s-01") !== null, "作答");
    expect(q(".grading-main-title")?.textContent).toContain("第 1 题");
    expect(q('.grading-rail-group-head[data-group="grading"]')!.textContent).toContain("0 题");
    expect(objectiveToggle()!.getAttribute("aria-expanded")).toBe("true");
    expect(railItem("q-1")!.getAttribute("aria-current")).toBe("true");
  });

  it("有待复核作答的选择题挪进「需要批改」组", async () => {
    on("GET", "/api/assignments/a-1/questions/q-1/answers", () =>
      jsonResponse({ ...Q1, answers: [makeAnswerRow("s-01", "陈思远", { score: null, needsReview: true }, { choiceKeys: ["B"] })] }),
    );
    await renderPage();
    await waitFor(() => railItem("q-1") !== null, "q-1 进需要批改组");
    expect(objectiveToggle()).toBeNull();
    expect(q('.grading-rail-group-head[data-group="grading"]')!.textContent).toContain("3 题");
  });

  it("选择题给分栏默认只读：「自动判分 N 分」+ 学生选项 / 正确答案；「改分」展开分数按钮，改分照常 PUT", async () => {
    on("PUT", "/api/submissions/s-01/scores/q-1", () => jsonResponse({}));
    await renderPage("/assignments/a-1?question=q-1");
    await waitFor(() => card("s-01") !== null, "q-1 作答");
    const panel = card("s-01")!;
    expect(panel.querySelector('.grading-score[data-readonly="true"]')).not.toBeNull();
    expect(panel.querySelector(".grading-auto-line")?.textContent).toBe("自动判分 5 分");
    expect(panel.querySelector(".grading-choice-compare")?.textContent).toBe("学生选项 A正确答案 A");
    expect(panel.querySelector(".grading-score-btn")).toBeNull();

    await clickEl(panel.querySelector('[data-action="edit-score"]'));
    expect(card("s-01")!.querySelector('.grading-score[data-readonly="false"]')).not.toBeNull();
    const values = [...card("s-01")!.querySelectorAll(".grading-score-btn[data-score]")].map((button) => button.getAttribute("data-score"));
    expect(values).toEqual(["0", "1", "2", "3", "4", "5"]);
    // 自动判的 5 分带标记且高亮。
    expect(scoreBtn(card("s-01")!, 5)!.getAttribute("data-auto")).toBe("true");
    expect(scoreBtn(card("s-01")!, 5)!.getAttribute("aria-pressed")).toBe("true");
    await clickEl(scoreBtn(card("s-01")!, 3));
    await waitFor(() => callsTo("PUT", "/api/submissions/s-01/scores/q-1").length === 1, "改分请求");
    expect(callsTo("PUT", "/api/submissions/s-01/scores/q-1")[0]!.body).toEqual({ score: 3, comment: null });

    // 「收起」回到只读。
    await idle();
    await clickEl(card("s-01")!.querySelector('[data-action="cancel-edit"]'));
    expect(card("s-01")!.querySelector('.grading-score[data-readonly="true"]')).not.toBeNull();
  });
});

describe("GradingPage · 分数按钮排", () => {
  it("超过 10 个按钮折成两行；当前分高亮；自动给分的数带标记与文字说明；点一个分数即提交", async () => {
    const server = trackQ2Scores();
    await renderPage();
    await openQuestion("q-2");
    const panel = card("s-01")!;
    const row = panel.querySelector<HTMLElement>(".grading-score-buttons")!;
    expect(row.classList.contains("is-two-rows")).toBe(true);
    expect(row.style.getPropertyValue("--score-cols")).toBe("6");
    expect(row.getAttribute("role")).toBe("group");

    const seven = scoreBtn(panel, 7)!;
    expect(seven.getAttribute("aria-pressed")).toBe("true");
    expect(seven.getAttribute("data-auto")).toBe("true");
    expect(seven.getAttribute("aria-label")).toBe("7 分（自动给分 7 分）");
    expect(seven.querySelector(".grading-score-auto-dot")).not.toBeNull();
    expect(scoreBtn(panel, 8)!.getAttribute("aria-pressed")).toBe("false");
    expect(scoreBtn(panel, 8)!.hasAttribute("data-auto")).toBe(false);
    expect(panel.querySelector(".grading-score-legend")?.textContent).toBe("自动给分");

    await clickEl(scoreBtn(panel, 8));
    await waitFor(() => server.puts().length === 1, "点分即提交");
    expect(callsTo("PUT", "/api/submissions/s-01/scores/q-2")[0]!.body).toEqual({ score: 8, comment: null });
    await waitFor(() => scoreBtn(card("s-01")!, 8)?.getAttribute("aria-pressed") === "true", "重取后高亮 8");
    expect(scoreBtn(card("s-01")!, 7)!.getAttribute("aria-pressed")).toBe("false");
    // 改分后自动给分的标记仍在 7 上（aiScore 保留）。
    expect(scoreBtn(card("s-01")!, 7)!.getAttribute("data-auto")).toBe("true");
  });

  it("+½：有分数时切换即提交整数部分 + 0.5；开着半分点整数也叠加 0.5；满分按钮在半分下禁用", async () => {
    const server = trackQ2Scores();
    await renderPage();
    await openQuestion("q-2");
    await clickEl(halfBtn(card("s-01")!));
    await waitFor(() => server.puts().length === 1, "半分提交");
    expect(server.puts()).toEqual([7.5]);
    await idle();
    expect(halfBtn(card("s-01")!)!.getAttribute("aria-pressed")).toBe("true");
    expect(scoreBtn(card("s-01")!, 7)!.getAttribute("aria-pressed")).toBe("true");
    expect(card("s-01")!.querySelector(".grading-score-value")?.textContent).toBe("7.5");
    expect(scoreBtn(card("s-01")!, 10)!.disabled).toBe(true);

    await clickEl(scoreBtn(card("s-01")!, 3));
    await waitFor(() => server.puts().length === 2, "3.5");
    expect(server.puts()).toEqual([7.5, 3.5]);
    await idle();

    // 再切一次半分：去掉 0.5。
    await clickEl(halfBtn(card("s-01")!));
    await waitFor(() => server.puts().length === 3, "去半分");
    expect(server.puts()).toEqual([7.5, 3.5, 3]);
  });

  it("满分是 x.5 时开半分能选到满分", async () => {
    const items = [ITEMS[0]!, ITEMS[1]!, { ...ITEMS[2]!, maxScore: 2.5 }];
    on("GET", "/api/assignments/a-1", () => jsonResponse(makeAssignment({ items })));
    on("GET", "/api/assignments/a-1/questions/q-3/answers", () =>
      jsonResponse({ item: items[2]!, answers: [makeAnswerRow("s-01", "陈思远", { score: null, needsReview: true }, { text: "3" })] }),
    );
    on("PUT", "/api/submissions/s-01/scores/q-3", () => jsonResponse({}));
    await renderPage("/assignments/a-1?question=q-3");
    await waitFor(() => card("s-01") !== null, "q-3 作答");
    const panel = card("s-01")!;
    expect([...panel.querySelectorAll(".grading-score-btn[data-score]")].map((button) => button.getAttribute("data-score"))).toEqual(["0", "1", "2"]);
    // 没有分数时切半分只切开关，不提交。
    await clickEl(halfBtn(panel));
    expect(callsTo("PUT", "/api/submissions/s-01/scores/q-3")).toHaveLength(0);
    expect(halfBtn(panel)!.getAttribute("aria-pressed")).toBe("true");
    expect(scoreBtn(panel, 2)!.disabled).toBe(false);
    await clickEl(scoreBtn(panel, 2));
    await waitFor(() => callsTo("PUT", "/api/submissions/s-01/scores/q-3").length === 1, "满分 2.5");
    expect(callsTo("PUT", "/api/submissions/s-01/scores/q-3")[0]!.body).toEqual({ score: 2.5, comment: null });
  });

  it("评语：回车或「保存评语」按当前分数连同评语提交", async () => {
    const server = trackQ2Scores();
    await renderPage();
    await openQuestion("q-2");
    expect(card("s-01")!.querySelector('[data-action="save-question-comment"]')).toBeNull();
    await typeValue(card("s-01")!.querySelector('input[aria-label="本题评语"]'), "步骤清楚");
    await clickEl(card("s-01")!.querySelector('[data-action="save-question-comment"]'));
    await waitFor(() => server.puts().length === 1, "保存评语");
    expect(callsTo("PUT", "/api/submissions/s-01/scores/q-2")[0]!.body).toEqual({ score: 7, comment: "步骤清楚" });
  });
});

describe("GradingPage · 数字键打分", () => {
  it("当前卡片上数字键直接选分；满分 ≥ 10 时先按 1 再按 0（600ms 内）是 10，单按 1 等 600ms 后落 1；. / H 切半分", async () => {
    const server = trackQ2Scores();
    await renderPage();
    await openQuestion("q-2");
    expect(card("s-01")!.getAttribute("data-active")).toBe("true");

    await keyOn(document.body, "8");
    await waitFor(() => server.puts().length === 1, "8");
    expect(server.puts()).toEqual([8]);
    await idle();

    await keyOn(document.body, "1");
    await keyOn(document.body, "0");
    await waitFor(() => server.puts().length === 2, "10");
    expect(server.puts()).toEqual([8, 10]);
    await idle();

    await keyOn(document.body, "1");
    await settle(100);
    expect(server.puts()).toHaveLength(2); // 还在等第二位
    await settle(650);
    await waitFor(() => server.puts().length === 3, "单按 1");
    expect(server.puts()).toEqual([8, 10, 1]);
    await idle();

    await keyOn(document.body, "h");
    await waitFor(() => server.puts().length === 4, "h 半分");
    expect(server.puts()).toEqual([8, 10, 1, 1.5]);
    await idle();
    await keyOn(document.body, ".");
    await waitFor(() => server.puts().length === 5, ". 去半分");
    expect(server.puts()).toEqual([8, 10, 1, 1.5, 1]);
  });

  it("数字键只作用在当前卡片；输入框里、带 Shift 时不打分", async () => {
    const server = trackQ2Scores();
    on("PUT", "/api/submissions/s-02/scores/q-2", () => jsonResponse({}));
    await renderPage();
    await openQuestion("q-2");
    await keyOn(card("s-01")!.querySelector('input[aria-label="本题评语"]'), "5");
    await keyOn(document.body, "5", { shiftKey: true });
    await settle();
    expect(server.puts()).toHaveLength(0);

    await keyOn(document.body, "j");
    expect(card("s-02")!.getAttribute("data-active")).toBe("true");
    await keyOn(document.body, "4");
    await waitFor(() => callsTo("PUT", "/api/submissions/s-02/scores/q-2").length === 1, "第二份");
    expect(callsTo("PUT", "/api/submissions/s-02/scores/q-2")[0]!.body).toEqual({ score: 4, comment: null });
    expect(server.puts()).toHaveLength(0);
  });

  it("满分 < 10 时按 1 立即落分（不等第二位）；超过满分的数字忽略", async () => {
    const items = [ITEMS[0]!, ITEMS[1]!, ITEMS[2]!];
    on("GET", "/api/assignments/a-1/questions/q-3/answers", () =>
      jsonResponse({ item: items[2]!, answers: [makeAnswerRow("s-01", "陈思远", { score: null, needsReview: true }, { text: "3" })] }),
    );
    on("PUT", "/api/submissions/s-01/scores/q-3", () => jsonResponse({}));
    await renderPage("/assignments/a-1?question=q-3");
    await waitFor(() => card("s-01") !== null, "q-3 作答");
    await keyOn(document.body, "9");
    await settle();
    expect(callsTo("PUT", "/api/submissions/s-01/scores/q-3")).toHaveLength(0);
    await keyOn(document.body, "1");
    await waitFor(() => callsTo("PUT", "/api/submissions/s-01/scores/q-3").length === 1, "立即落 1");
    expect(callsTo("PUT", "/api/submissions/s-01/scores/q-3")[0]!.body).toEqual({ score: 1, comment: null });
  });
});
