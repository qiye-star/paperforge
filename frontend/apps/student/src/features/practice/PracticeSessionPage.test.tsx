// @vitest-environment happy-dom
/**
 * 练习会话（Task 18，R27 两轮交卷）：作答 → 交卷 → 填空不匹配进入「等你确认」中间态（作答锁定、亮标准答案、
 * 全部自判完才能确认）→ 第二轮只带 selfJudgedCorrect → 小结（做对数环）。另测：有没做的题交卷先确认；
 * 刷新后停在「等你确认」时仍能自判；全页不含「AI」与朱红类。
 */
import type { components } from "@jianti/api-client";
import { confirmIn, dialogByTitle, typeValue, type UiMounted } from "@jianti/ui/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buttonByText,
  click,
  expectNoAiNoAttention,
  installFetch,
  jsonResponse,
  makeSession,
  mountAt,
  settle,
  type FetchStub,
} from "../results/learningTestKit";
import { PracticeSessionPage } from "./PracticeSessionPage";

type Session = components["schemas"]["PracticeSessionOut"];
type Result = components["schemas"]["PracticeResultOut"];

const SESSION_PATH = "/api/student/practice/s-1";
const SUBMIT_PATH = "/api/student/practice/s-1/submit";

const QUESTIONS: Session["questions"] = [
  {
    questionId: "q-a",
    position: 1,
    question: {
      number: "1",
      type: "single",
      stem: "一次函数 y = 2x − 4 与 y 轴交点是（　　）",
      options: [
        { key: "A", content: "(0, −4)" },
        { key: "B", content: "(2, 0)" },
      ],
      assets: [],
      material: null,
    },
  },
  {
    questionId: "q-b",
    position: 2,
    question: { number: "2", type: "fill", stem: "√2 的相反数是 ____", options: [], assets: [], material: null },
  },
];

const ROUND_ONE: Result = {
  score: null,
  items: [
    { questionId: "q-a", correct: true, needsSelfJudge: false, standardAnswer: "A", analysis: "x = 0 时 y = −4。" },
    { questionId: "q-b", correct: null, needsSelfJudge: true, standardAnswer: "$-\\sqrt{2}$", analysis: "相反数只变符号。" },
  ],
};

const ROUND_TWO: Result = {
  score: 100,
  items: [ROUND_ONE.items[0]!, { ...ROUND_ONE.items[1]!, correct: true, needsSelfJudge: false }],
};

let stub: FetchStub;
let mounted: UiMounted | null = null;
let server: Session;

beforeEach(() => {
  window.localStorage.clear();
  server = makeSession({ questions: QUESTIONS });
  stub = installFetch();
  stub.on("GET", SESSION_PATH, () => jsonResponse(server));
  stub.on("POST", SUBMIT_PATH, (call) => {
    const answers = (call.body as { answers: Array<{ selfJudgedCorrect?: boolean }> }).answers;
    const second = answers.some((answer) => answer.selfJudgedCorrect !== undefined);
    const result = second ? ROUND_TWO : ROUND_ONE;
    server = { ...server, results: result, finishedAt: second ? "2026-09-28T08:30:00Z" : null };
    return jsonResponse(result);
  });
});

afterEach(async () => {
  await mounted?.unmount();
  mounted = null;
  vi.unstubAllGlobals();
});

async function open(): Promise<HTMLElement> {
  mounted = await mountAt(<PracticeSessionPage />, "/practice/:sessionId", "/practice/s-1");
  return mounted.container;
}

const phase = (container: HTMLElement) => container.querySelector("[data-phase]")?.getAttribute("data-phase");
const submits = () => stub.callsTo("POST", SUBMIT_PATH).map((call) => call.body);

describe("PracticeSessionPage", () => {
  it("作答 → 交卷 → 等你确认 → 自判 → 小结", async () => {
    const container = await open();
    expect(phase(container)).toBe("answering");

    // 第 1 题：选 A（选中即圈）
    await click(container.querySelector('[data-option="A"]'));
    expect(container.querySelector('[data-option="A"]')?.getAttribute("aria-checked")).toBe("true");
    expect(container.querySelector('[data-option="A"] .st-loop.draw')).not.toBeNull();
    await click(buttonByText(container, "下一题"));

    // 第 2 题：填空
    await typeValue(container.querySelector("[data-fill-input]"), "-√2");
    await click(container.querySelector("[data-submit-practice]"));
    await settle();
    expect(submits()[0]).toEqual({
      answers: [
        { questionId: "q-a", choiceKeys: ["A"] },
        { questionId: "q-b", text: "-√2" },
      ],
    });

    // 中间态：不是已完成、也不是作答中
    expect(phase(container)).toBe("confirming");
    expect(container.textContent).toContain("等你确认");
    expect(container.querySelector("[data-submit-practice]")).toBeNull();
    const pending = container.querySelector('[data-review="q-b"]');
    expect(pending?.getAttribute("data-verdict")).toBe("pending");
    expect(pending?.textContent).toContain("-√2"); // 我的作答还在
    expect(container.querySelector('[data-review="q-a"]')?.getAttribute("data-verdict")).toBe("right");
    const confirm = () => container.querySelector<HTMLButtonElement>("[data-confirm-self-judge]");
    expect(confirm()?.disabled).toBe(true);

    await click(pending?.querySelector('[data-judge="right"]'));
    expect(pending?.querySelector('[data-judge="right"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(confirm()?.disabled).toBe(false);
    await click(confirm());
    await settle();
    expect(submits()[1]).toEqual({ answers: [{ questionId: "q-b", selfJudgedCorrect: true }] });

    expect(phase(container)).toBe("finished");
    expect(container.querySelector("[data-right-count]")?.textContent).toBe("2 / 2");
    expect(container.textContent).toContain("练完了，这次做对 2 道");
    expectNoAiNoAttention(container);
  });

  it("还有没做的题时交卷先确认", async () => {
    const container = await open();
    await click(buttonByText(container, "下一题"));
    await click(container.querySelector("[data-submit-practice]"));
    expect(dialogByTitle("还有题没做，要交卷吗？").textContent).toContain("还有 2 道没做");
    expect(submits()).toHaveLength(0);
    await confirmIn("还有题没做，要交卷吗？");
    await settle();
    expect(submits()[0]).toEqual({ answers: [] });
  });

  it("刷新后停在「等你确认」：作答不回显，但仍能自判完成", async () => {
    server = { ...server, results: ROUND_ONE };
    const container = await open();
    expect(phase(container)).toBe("confirming");
    const pending = container.querySelector('[data-review="q-b"]');
    expect(pending?.textContent).toContain("刷新后看不到这次的作答");
    await click(pending?.querySelector('[data-judge="miss"]'));
    await click(container.querySelector("[data-confirm-self-judge]"));
    await settle();
    expect(submits()[0]).toEqual({ answers: [{ questionId: "q-b", selfJudgedCorrect: false }] });
  });

  it("已完成的练习直接看小结与逐题答案解析", async () => {
    server = { ...server, results: { score: 50, items: [ROUND_ONE.items[0]!, { ...ROUND_ONE.items[1]!, correct: false, needsSelfJudge: false }] }, finishedAt: "2026-09-28T08:30:00Z" };
    const container = await open();
    expect(phase(container)).toBe("finished");
    expect(container.querySelector("[data-right-count]")?.textContent).toBe("1 / 2");
    expect(container.querySelector('[data-review="q-b"]')?.getAttribute("data-verdict")).toBe("miss");
    expect(container.textContent).toContain("相反数只变符号");
    expect(container.textContent).toContain("没做对的 1 道已经放进错题本");
  });
});
