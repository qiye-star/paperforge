// @vitest-environment happy-dom
/**
 * 错题本（Task 18）：待巩固 / 已掌握切换与计数、移除要先确认（确认前不发 DELETE）、标记已掌握、
 * 「重做」按 practicable 显示并以该题发起 by_mistake 练习、「今天先复习」叠放翻页、全页不含「AI」与朱红类。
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
  const element = container.querySelector<HTMLElement>(`.sm-grid [data-mistake="${id}"]`);
  if (!element) throw new Error(`找不到错题卡 ${id}`);
  return element;
}

describe("MistakesPage", () => {
  it("一次取全部（含已掌握），按掌握与否分两组并切换", async () => {
    const container = await open();
    expect(stub.callsTo("GET", LIST)[0]?.url.search).toBe("?includeMastered=true");
    const ids = () => [...container.querySelectorAll(".sm-grid [data-mistake]")].map((element) => element.getAttribute("data-mistake"));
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
    expect(card(container, "m-1").textContent).toContain("错 3 次 · 最近一次 9 月 22 日");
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

  it("今天先复习：未掌握前几道叠放，「先看下一道」整叠挪一位", async () => {
    const container = await open();
    const layers = () =>
      Object.fromEntries(
        [...container.querySelectorAll(".sm-stack [data-mistake], .sm-stack .sm-sc")].map((element) => [
          element.querySelector(".sm-sc-stem .sl-stem")?.textContent,
          element.getAttribute("data-stack-layer"),
        ]),
      );
    expect(layers()).toEqual({ "化简 √(a²)": "l0", 证明题: "l1" });
    await click(container.querySelector("[data-stack-next]"));
    // 只有两张时，看过的那张回到叠底（l1）；三张以上时它向左滑出（out）。
    expect(layers()).toEqual({ "化简 √(a²)": "l1", 证明题: "l0" });
  });

  it("空错题本显示空状态，不显示叠放卡", async () => {
    stub.on("GET", LIST, () => jsonResponse([]));
    const container = await open();
    expect(container.querySelector(".sm-review")).toBeNull();
    expect(container.textContent).toContain("错题本是空的");
  });
});
