// @vitest-environment happy-dom
/**
 * 错题本（Task 18）：待巩固 / 已掌握切换与计数、移除要先确认（确认前不发 DELETE）、标记已掌握、
 * 「重做」按 practicable 显示并以该题发起 by_mistake 练习、筛选与排序、全页不含「AI」与朱红类。
 */
import { cancelIn, confirmIn, dialogByTitle, type UiMounted } from "@jianti/ui/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buttonByText,
  click,
  emptyResponse,
  expectNoAiNoAttention,
  installFetch,
  jsonResponse,
  location,
  makeMistake,
  makeQuestion,
  mountAt,
  settle,
  type FetchStub,
} from "../results/learningTestKit";
import { MistakesPage } from "./MistakesPage";

const LIST = "/api/student/mistakes";

const MISTAKES = [
  makeMistake({ questionId: "m-1", question: makeQuestion({ stem: "化简 √(a²)" }), wrongCount: 3, practicable: true }),
  makeMistake({ questionId: "m-2", question: makeQuestion({ stem: "证明题", type: "answer", options: [] }), practicable: false, source: "practice" }),
  makeMistake({ questionId: "m-3", question: makeQuestion({ stem: "已经会了的题" }), masteredAt: "2026-09-25T08:00:00Z" }),
];

let stub: FetchStub;
let mounted: UiMounted | null = null;

beforeEach(() => {
  stub = installFetch();
  stub.on("GET", LIST, () => jsonResponse(MISTAKES));
  stub.on("DELETE", "/api/student/mistakes/m-1", () => emptyResponse());
  stub.on("POST", "/api/student/mistakes/m-1/mastered", () => jsonResponse({ ...MISTAKES[0], masteredAt: "2026-09-28T08:00:00Z" }));
  stub.on("POST", "/api/student/practice", () => jsonResponse({ id: "s-9", mode: "by_mistake", startedAt: "", finishedAt: null, results: null, questions: [] }, 201));
});

afterEach(async () => {
  await mounted?.unmount();
  mounted = null;
  vi.unstubAllGlobals();
});

async function open(): Promise<HTMLElement> {
  mounted = await mountAt(<MistakesPage />, "/mistakes", "/mistakes");
  return mounted.container;
}

function card(container: HTMLElement, id: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`.sm-list [data-mistake="${id}"]`);
  if (!element) throw new Error(`找不到错题卡 ${id}`);
  return element;
}

describe("MistakesPage", () => {
  it("一次取全部（含已掌握），按掌握与否分两组并切换", async () => {
    const container = await open();
    expect(stub.callsTo("GET", LIST)[0]?.url.search).toBe("?includeMastered=true");
    const ids = () => [...container.querySelectorAll(".sm-list [data-mistake]")].map((element) => element.getAttribute("data-mistake"));
    expect(ids()).toEqual(["m-1", "m-2"]);
    expect(container.querySelector(".sl-sum")?.textContent).toContain("2 道待巩固");
    expect(container.querySelector(".sl-sum")?.textContent).toContain("已经掌握 1 道");
    await click(buttonByText(container, "已掌握"));
    expect(ids()).toEqual(["m-3"]);
    expect(card(container, "m-3").querySelector("[data-mastered-at]")?.textContent).toContain("9 月 25 日 掌握");
    expect(card(container, "m-3").querySelector("[data-master]")).toBeNull();
    expect(card(container, "m-3").querySelector("[data-redo]")).toBeNull();
    expectNoAiNoAttention(container);
  });

  it("错几次、最近一次、来源", async () => {
    const container = await open();
    expect(card(container, "m-1").textContent).toContain("错 3 次");
    expect(card(container, "m-1").textContent).toContain("最近一次 9 月 22 日");
    expect(card(container, "m-1").textContent).toContain("来自作业");
    expect(card(container, "m-2").textContent).toContain("来自练习");
  });

  it("「重做」只在 practicable 时显示，点了以该题发起 by_mistake 练习并跳转", async () => {
    const container = await open();
    expect(card(container, "m-2").querySelector("[data-redo]")).toBeNull();
    await click(card(container, "m-1").querySelector("[data-redo]"));
    const posts = stub.callsTo("POST", "/api/student/practice");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toEqual({ mode: "by_mistake", questionIds: ["m-1"], count: 5 });
    expect(location.path).toBe("/practice/s-9");
  });

  it("「重做待巩固的题」只带能练的未掌握错题", async () => {
    const container = await open();
    await click(container.querySelector("[data-redo-all]"));
    expect(stub.callsTo("POST", "/api/student/practice")[0]?.body).toEqual({ mode: "by_mistake", questionIds: ["m-1"], count: 5 });
  });

  it("移除要先确认：取消不发请求，确认才 DELETE 并重取", async () => {
    const container = await open();
    await click(card(container, "m-1").querySelector("[data-remove]"));
    expect(dialogByTitle("从错题本移出这道题？").textContent).toContain("以后再做错");
    // 确认键不是朱红（学生端不用 danger 色调）
    expect(dialogByTitle("从错题本移出这道题？").querySelector("[data-dialog-confirm]")?.className).not.toMatch(/danger/);
    await cancelIn("从错题本移出这道题？");
    expect(stub.callsTo("DELETE", "/api/student/mistakes/m-1")).toHaveLength(0);

    await click(card(container, "m-1").querySelector("[data-remove]"));
    const before = stub.callsTo("GET", LIST).length;
    await confirmIn("从错题本移出这道题？");
    await settle();
    expect(stub.callsTo("DELETE", "/api/student/mistakes/m-1")).toHaveLength(1);
    expect(stub.callsTo("GET", LIST).length).toBeGreaterThan(before);
  });

  it("标记已掌握：POST …/mastered 后重取列表", async () => {
    const container = await open();
    const before = stub.callsTo("GET", LIST).length;
    await click(card(container, "m-1").querySelector("[data-master]"));
    expect(stub.callsTo("POST", "/api/student/mistakes/m-1/mastered")).toHaveLength(1);
    expect(stub.callsTo("GET", LIST).length).toBeGreaterThan(before);
  });

  it("侧栏：掌握进度（已掌握 / 全部）；按题型、来源筛选，计数与列表对得上，可清除", async () => {
    const container = await open();
    const ids = () => [...container.querySelectorAll(".sm-list [data-mistake]")].map((element) => element.getAttribute("data-mistake"));
    expect(container.querySelector("[data-progress]")?.textContent).toContain("1 / 3 道");
    const filters = container.querySelector("[data-filters]") as HTMLElement;
    expect(filters.textContent).toContain("单选题1");
    expect(filters.textContent).toContain("解答题1");

    await click(buttonByText(filters, "解答题"));
    expect(ids()).toEqual(["m-2"]);
    // 解答题里没有来自作业的错题：这一项灰掉，不会点出空列表
    expect(buttonByText(filters, "来自作业")?.disabled).toBe(true);
    await click(buttonByText(filters, "来自练习"));
    expect(ids()).toEqual(["m-2"]);
    await click(container.querySelector("[data-clear-filter]"));
    expect(ids()).toEqual(["m-1", "m-2"]);
  });

  it("排序：默认最近做错在前，「错得最多」按次数", async () => {
    stub.on("GET", LIST, () =>
      jsonResponse([
        makeMistake({ questionId: "a", wrongCount: 1, lastWrongAt: "2026-09-25T08:00:00Z" }),
        makeMistake({ questionId: "b", wrongCount: 5, lastWrongAt: "2026-09-20T08:00:00Z" }),
        makeMistake({ questionId: "c", wrongCount: 2, lastWrongAt: "2026-09-27T08:00:00Z" }),
      ]),
    );
    const container = await open();
    const ids = () => [...container.querySelectorAll(".sm-list [data-mistake]")].map((element) => element.getAttribute("data-mistake"));
    expect(ids()).toEqual(["c", "a", "b"]);
    await click(buttonByText(container, "错得最多"));
    expect(ids()).toEqual(["b", "c", "a"]);
  });

  it("每条带序号与「错几次」，序号按当前列表从 01 起", async () => {
    const container = await open();
    expect(card(container, "m-1").querySelector(".sm-no")?.textContent).toBe("01");
    expect(card(container, "m-2").querySelector(".sm-no")?.textContent).toBe("02");
    expect(card(container, "m-1").querySelector(".sm-badge")?.textContent).toBe("错 3 次");
  });

  it("空错题本显示空状态，没有侧栏筛选", async () => {
    stub.on("GET", LIST, () => jsonResponse([]));
    const container = await open();
    expect(container.querySelector("[data-filters]")).toBeNull();
    expect(container.textContent).toContain("错题本是空的");
  });
});
