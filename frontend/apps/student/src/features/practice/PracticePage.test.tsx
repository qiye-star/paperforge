// @vitest-environment happy-dom
/**
 * 自主练习设置页（Task 18）：三种方式的创建请求体、题量、`practice_no_questions` 按 code 给可读提示、
 * 创建成功跳 `/practice/:id`、历史列表（完成的给分数，没完成的统一「没做完」——临时方案）。
 */
import { pickOption, type UiMounted } from "@jianti/ui/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buttonByText,
  click,
  expectNoAiNoAttention,
  installFetch,
  jsonResponse,
  location,
  makeSession,
  mountAt,
  problem,
  type FetchStub,
} from "../results/learningTestKit";
import { PracticePage } from "./PracticePage";

const OPTIONS = {
  tags: [
    { name: "一次函数", count: 12 },
    { name: "勾股定理", count: 8 },
  ],
  subjects: ["数学", "物理"],
  stages: ["middle"],
  mistakeCount: 4,
};

let stub: FetchStub;
let mounted: UiMounted | null = null;

beforeEach(() => {
  stub = installFetch();
  stub.on("GET", "/api/student/practice/options", () => jsonResponse(OPTIONS));
  stub.on("GET", "/api/student/practice", () =>
    jsonResponse([
      { id: "p-done", mode: "by_tag", status: "completed", startedAt: "2026-09-26T08:00:00Z", finishedAt: "2026-09-26T08:20:00Z", score: 80, questionCount: 10 },
      { id: "p-open", mode: "random", status: "in_progress", startedAt: "2026-09-27T08:00:00Z", finishedAt: null, score: null, questionCount: 5 },
      { id: "p-confirm", mode: "by_mistake", status: "awaiting_confirm", startedAt: "2026-09-25T08:00:00Z", finishedAt: null, score: null, questionCount: 6 },
    ]),
  );
  stub.on("POST", "/api/student/practice", () => jsonResponse(makeSession({ id: "s-new" }), 201));
});

afterEach(async () => {
  await mounted?.unmount();
  mounted = null;
  vi.unstubAllGlobals();
});

async function open(): Promise<HTMLElement> {
  mounted = await mountAt(<PracticePage />, "/practice", "/practice");
  return mounted.container;
}

const start = (container: HTMLElement) => container.querySelector<HTMLButtonElement>("[data-start-practice]");
const posted = () => stub.callsTo("POST", "/api/student/practice").map((call) => call.body);

describe("PracticePage", () => {
  it("按知识点：不选知识点不能开始；选两个、题量 20 → 请求体只带 tags 与 count，成功后跳转", async () => {
    const container = await open();
    expect(start(container)?.disabled).toBe(true);
    await click(container.querySelector('[data-tag="一次函数"]'));
    await click(container.querySelector('[data-tag="勾股定理"]'));
    await click(buttonByText(container, "20 道"));
    expect(container.querySelector("[data-summary-scope]")?.textContent).toBe("一次函数、勾股定理");
    expect(start(container)?.disabled).toBe(false);
    await click(start(container));
    expect(posted()).toEqual([{ mode: "by_tag", tags: ["一次函数", "勾股定理"], count: 20 }]);
    expect(location.path).toBe("/practice/s-new");
  });

  it("错题重做：请求体只有 mode 与 count（默认 10）", async () => {
    const container = await open();
    await click(container.querySelector('[data-mode="by_mistake"]'));
    expect(container.textContent).toContain("能练 4 道");
    await click(start(container));
    expect(posted()).toEqual([{ mode: "by_mistake", count: 10 }]);
  });

  it("随机：选了学科带 subject，没选学段就不带 stage", async () => {
    const container = await open();
    await click(container.querySelector('[data-mode="random"]'));
    await pickOption("学科", "物理");
    await click(buttonByText(container, "5 道"));
    await click(start(container));
    expect(posted()).toEqual([{ mode: "random", count: 5, subject: "物理" }]);
  });

  it("没题时按 error.code 给可读提示，停在本页", async () => {
    stub.on("POST", "/api/student/practice", () => problem(422, "practice_no_questions"));
    const container = await open();
    await click(container.querySelector('[data-mode="by_mistake"]'));
    await click(start(container));
    expect(container.querySelector("[data-practice-error]")?.textContent).toContain("没找到能练的题");
    expect(container.textContent).not.toContain("服务端文案");
    expect(location.path).toBe("/practice");
  });

  it("错题本里没有能练的题时，错题重做不能开始", async () => {
    stub.on("GET", "/api/student/practice/options", () => jsonResponse({ ...OPTIONS, mistakeCount: 0 }));
    const container = await open();
    await click(container.querySelector('[data-mode="by_mistake"]'));
    expect(start(container)?.disabled).toBe(true);
    expect(container.textContent).toContain("错题本里暂时没有能重做的题");
  });

  it("历史：按 status 标「没做完 / 等你确认 / 已完成」，已完成的显示分数", async () => {
    const container = await open();
    const row = (id: string) => container.querySelector(`[data-practice-row="${id}"]`);
    const label = (id: string) => row(id)?.querySelector("[data-status-label]")?.textContent;
    expect(label("p-done")).toBe("已完成");
    expect(row("p-done")?.textContent).toContain("得分 80");
    expect(row("p-done")?.querySelector(".st-ring")).not.toBeNull();
    expect(row("p-done")?.querySelector("a")?.textContent).toBe("看结果");
    expect(row("p-done")?.querySelector("a")?.getAttribute("href")).toBe("/practice/p-done");
    expect(label("p-open")).toBe("没做完");
    expect(row("p-open")?.querySelector("a")?.textContent).toBe("接着做");
    expect(label("p-confirm")).toBe("等你确认");
    expect(row("p-confirm")?.querySelector("a")?.textContent).toBe("去确认");
    expect(row("p-confirm")?.querySelector(".st-ring")).toBeNull();
    // 新的在前
    expect([...container.querySelectorAll("[data-practice-row]")].map((r) => r.getAttribute("data-practice-row"))).toEqual([
      "p-open",
      "p-done",
      "p-confirm",
    ]);
    expectNoAiNoAttention(container);
  });
});
