// @vitest-environment happy-dom
/**
 * 单份成绩页（Task 18）：未发布只显示「批改中」且 DOM 不含任何分数；发布后显示总分、正确答案、解析；
 * 无标准答案的题不显示正确答案；得分环每份成绩只揭晓一次（localStorage 读写失败时直接给终值）；
 * 逐题筛选；错题本标记与「去重做」；全页不含「AI」与朱红类。
 */
import type { components } from "@jianti/api-client";
import type { UiMounted } from "@jianti/ui/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buttonByText,
  click,
  expectNoAiNoAttention,
  installFetch,
  jsonResponse,
  location,
  makeAnswer,
  makeMistake,
  makeQuestion,
  mountAt,
  problem,
  type FetchStub,
} from "./learningTestKit";
import { ResultPage } from "./ResultPage";
import { REVEALED_STORAGE_KEY } from "./revealOnce";

type MyResult = components["schemas"]["MyResultOut"];

const RESULT_PATH = "/api/student/submissions/sub-1/result";
const MISTAKES_PATH = "/api/student/mistakes";

function makeResult(): MyResult {
  return {
    title: "实数 · 单元检测",
    totalScore: 17.5,
    maxScore: 30,
    teacherComment: "计算很扎实，注意绝对值的符号判断。",
    items: [
      {
        questionId: "q-right",
        position: 1,
        maxScore: 10,
        score: 10,
        question: makeQuestion({ number: "1" }),
        answer: makeAnswer({ choiceKeys: ["C"] }),
        comment: null,
        keyPoints: null,
      },
      {
        questionId: "q-part",
        position: 2,
        maxScore: 10,
        score: 7.5,
        question: makeQuestion({ number: "2", type: "answer", stem: "化简 $\\sqrt{a^2}$", options: [], answer: "|a|", analysis: "先判断 a 的正负。" }),
        answer: makeAnswer({ text: "a" }),
        comment: "思路对，漏了符号。",
        keyPoints: [
          { point: "写出 √(a²) = |a|", earned: true },
          { point: "按 a < 0 去绝对值", earned: false },
        ],
      },
      {
        questionId: "q-miss",
        position: 3,
        maxScore: 10,
        score: 0,
        question: makeQuestion({ number: "3", type: "answer", stem: "证明 √2 是无理数。", options: [], answer: null, analysis: null }),
        answer: makeAnswer({ text: "不会" }),
        comment: "反证法，课本第 12 页。",
        keyPoints: null,
      },
    ],
  };
}

let stub: FetchStub;
let mounted: UiMounted | null = null;

beforeEach(() => {
  window.localStorage.clear();
  stub = installFetch();
  stub.on("GET", MISTAKES_PATH, () => jsonResponse([makeMistake({ questionId: "q-miss", practicable: true })]));
  stub.on("POST", "/api/student/practice", () => jsonResponse({ id: "s-new", mode: "by_mistake", startedAt: "", finishedAt: null, results: null, questions: [] }, 201));
});

afterEach(async () => {
  await mounted?.unmount();
  mounted = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function open(): Promise<UiMounted> {
  mounted = await mountAt(<ResultPage />, "/assignments/:submissionId/result", "/assignments/sub-1/result");
  return mounted;
}

function row(container: HTMLElement, id: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-question-row="${id}"]`);
  if (!element) throw new Error(`找不到题目行 ${id}`);
  return element;
}

describe("ResultPage 未发布", () => {
  it("结果 404 时显示「老师正在批改」，页面上没有任何分数", async () => {
    stub.on("GET", RESULT_PATH, () => problem(404, "not_found"));
    const { container } = await open();
    expect(container.querySelector('[data-result-state="grading"]')).not.toBeNull();
    expect(container.textContent).toContain("老师正在批改");
    expect(container.querySelector("[data-total-score]")).toBeNull();
    expect(container.querySelector(".st-ring")).toBeNull();
    expect(container.textContent).not.toMatch(/\d/);
    expect(container.textContent).not.toContain("满分");
    // 批改中不去取错题本（不需要）
    expect(stub.callsTo("GET", MISTAKES_PATH)).toHaveLength(0);
    expectNoAiNoAttention(container);
  });
});

describe("ResultPage 已发布", () => {
  beforeEach(() => {
    stub.on("GET", RESULT_PATH, () => jsonResponse(makeResult()));
  });

  it("显示总分、三类计数与老师的话", async () => {
    const { container } = await open();
    expect(container.querySelector("[data-total-score]")?.textContent).toBe("17.5");
    expect(container.textContent).toContain("满分 30");
    const split = container.querySelector(".sr-split")?.textContent ?? "";
    expect(split).toContain("1做对");
    expect(split).toContain("1部分得分");
    expect(split).toContain("1还没掌握");
    expect(container.textContent).toContain("计算很扎实");
    expectNoAiNoAttention(container);
  });

  it("展开后显示我的作答、正确答案、解析、评语与要点", async () => {
    const { container } = await open();
    const part = row(container, "q-part");
    expect(part.querySelector("[data-standard-answer]")).toBeNull();
    await click(part.querySelector(".sr-qsum"));
    expect(part.querySelector(".sr-qsum")?.getAttribute("aria-expanded")).toBe("true");
    expect(part.querySelector("[data-standard-answer]")?.textContent).toContain("|a|");
    expect(part.querySelector("[data-analysis]")?.textContent).toContain("先判断 a 的正负");
    expect(part.querySelector("[data-question-comment]")?.textContent).toContain("思路对，漏了符号");
    expect(part.querySelector(".sr-points")?.textContent).toContain("按 a < 0 去绝对值");
    expect(part.querySelector(".mine")?.textContent).toContain("得分 7.5 / 10");
    expectNoAiNoAttention(container);
  });

  it("无标准答案（answer = null）的题不显示正确答案，只显示老师的批改", async () => {
    const { container } = await open();
    const miss = row(container, "q-miss");
    await click(miss.querySelector(".sr-qsum"));
    expect(miss.querySelector("[data-standard-answer]")).toBeNull();
    expect(miss.querySelector("[data-no-standard-answer]")?.textContent).toContain("以老师的批改为准");
    expect(miss.querySelector("[data-question-comment]")?.textContent).toContain("反证法");
    expect(miss.querySelector("[data-analysis]")).toBeNull();
  });

  it("逐题筛选：还没掌握 / 部分得分", async () => {
    const { container } = await open();
    expect(container.querySelectorAll("[data-question-row]")).toHaveLength(3);
    await click(buttonByText(container, "还没掌握"));
    expect([...container.querySelectorAll("[data-question-row]")].map((element) => element.getAttribute("data-question-row"))).toEqual(["q-miss"]);
    await click(buttonByText(container, "部分得分"));
    expect([...container.querySelectorAll("[data-question-row]")].map((element) => element.getAttribute("data-question-row"))).toEqual(["q-part"]);
  });

  it("题号圈按结果分色：做对 right、部分 part、没掌握 miss", async () => {
    const { container } = await open();
    expect(row(container, "q-right").querySelector(".st-qmark")?.getAttribute("data-kind")).toBe("right");
    expect(row(container, "q-part").querySelector(".st-qmark")?.getAttribute("data-kind")).toBe("part");
    expect(row(container, "q-miss").querySelector(".st-qmark")?.getAttribute("data-kind")).toBe("miss");
  });

  it("进了错题本的题标「已放进错题本」，「去重做」以该题发起 by_mistake 练习并跳转", async () => {
    const { container } = await open();
    const miss = row(container, "q-miss");
    await click(miss.querySelector(".sr-qsum"));
    expect(miss.textContent).toContain("已放进错题本");
    expect(row(container, "q-part").textContent).not.toContain("已放进错题本");
    await click(buttonByText(miss, "去重做"));
    const posts = stub.callsTo("POST", "/api/student/practice");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toEqual({ mode: "by_mistake", questionIds: ["q-miss"], count: 5 });
    expect(location.path).toBe("/practice/s-new");
  });

  it("得分环每份成绩只揭晓一次", async () => {
    const first = await open();
    const ring = () => first.container.querySelector<HTMLElement>(".sr-big-ring");
    expect(ring()?.getAttribute("data-reveal")).toBe("true");
    expect(ring()?.querySelector(".val")?.classList.contains("reveal")).toBe(true);
    expect(JSON.parse(window.localStorage.getItem(REVEALED_STORAGE_KEY) ?? "[]")).toContain("result:sub-1");
    await first.unmount();
    mounted = null;

    const second = await open();
    const again = second.container.querySelector<HTMLElement>(".sr-big-ring");
    expect(again?.getAttribute("data-reveal")).toBe("false");
    expect(again?.querySelector(".val")?.classList.contains("reveal")).toBe(false);
    // 终值始终在：dashoffset = 1 − 17.5/30
    expect(again?.querySelector<SVGElement>(".val")?.style.strokeDashoffset).toBe(String(Number((1 - 17.5 / 30).toFixed(4))));
    expect(second.container.querySelector("[data-total-score]")?.textContent).toBe("17.5");
  });

  it("localStorage 抛错时不演动画、直接显示终值", async () => {
    // 隐私模式 / 禁用存储：连 window.localStorage 这个属性都读不了。
    const original = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError");
      },
    });
    let container: HTMLElement;
    try {
      ({ container } = await open());
    } finally {
      if (original) Object.defineProperty(window, "localStorage", original);
    }
    const ring = container.querySelector<HTMLElement>(".sr-big-ring");
    expect(ring?.getAttribute("data-reveal")).toBe("false");
    expect(container.querySelector("[data-total-score]")?.textContent).toBe("17.5");
  });
});
