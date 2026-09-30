// @vitest-environment happy-dom
/**
 * 已选题列表（Task 12）：纯 props-in / dispatch-out。来源只在这里显示；非法分值不派发并标红；上移 / 下移按单元、
 * 到板块边界禁用；材料组成组显示；点行 = 选中（预览滚到该题）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { components } from "@jianti/api-client";

import { pickOption } from "@jianti/ui/test-utils";

import { buttonByText, click, createMount, typeInto, type Mounted } from "../settings/shared/domTestUtils";
import { ItemList } from "./ItemList";
import { makeBankMaterial, makeBankQuestion, makeSettings } from "./paperFixtures";
import type { PaperAction } from "./paperReducer";

type QuestionSourceOut = components["schemas"]["QuestionSourceOut"];

function source(questionId: string, documentName: string, number: string): QuestionSourceOut {
  return {
    documentId: `doc-${questionId}`,
    documentName,
    hasAnswer: true,
    number,
    questionId,
    sectionLabel: "",
    sourceRemoved: false,
    origin: "original",
    generatedFrom: null,
    uploadedAt: "2026-09-20T08:00:00Z",
  };
}

const material = makeBankMaterial({ id: "m", memberQuestionIds: ["m1", "m2"] });
const questions = {
  a: makeBankQuestion({
    id: "a",
    stem: "3. 计算 1+1",
    sources: [source("a", "2021 期中卷.pdf", "3"), source("a2", "副本.pdf", "3"), source("a3", "重传.pdf", "3")],
  }),
  m1: makeBankQuestion({ id: "m1", stem: "阅读第一问", material }),
  m2: makeBankQuestion({ id: "m2", stem: "阅读第二问", material }),
  c: makeBankQuestion({ id: "c", stem: "证明题", type: "answer" }),
};
const items = [
  { questionId: "a", sectionId: "objective", score: 5 },
  { questionId: "m1", sectionId: "objective", score: 5 },
  { questionId: "m2", sectionId: "objective", score: 5 },
  { questionId: "c", sectionId: "subjective", score: 10 },
];
const sections = makeSettings().sections;

let mounted: Mounted;
let dispatch: ReturnType<typeof vi.fn<(action: PaperAction) => void>>;

beforeEach(() => {
  mounted = createMount();
  dispatch = vi.fn<(action: PaperAction) => void>();
});

afterEach(async () => {
  await mounted.unmount();
});

async function renderList(unavailable: string[] = []) {
  await mounted.render(
    <ItemList
      items={items}
      questions={questions}
      sections={sections}
      selectedQuestionId="m1"
      unavailableIds={new Set(unavailable)}
      dispatch={dispatch}
    />,
  );
}

function row(id: string): HTMLElement {
  const element = mounted.container.querySelector<HTMLElement>(`[data-question-id="${id}"]`);
  if (!element) throw new Error(`没有 ${id} 这一行`);
  return element;
}

describe("ItemList", () => {
  it("表头、题号、去题号的题干、来源与「另见 N 份」、已不在题库", async () => {
    await renderList(["c"]);
    expect(mounted.container.textContent).toContain("已选 4 题");
    expect(mounted.container.textContent).toContain("来源只在这里显示，不印在卷上");
    const first = row("a");
    expect(first.querySelector(".pb-item-no")?.textContent).toBe("1");
    expect(first.querySelector(".pb-item-stem")?.textContent).toBe("计算 1+1");
    expect(first.querySelector(".pb-item-source")?.textContent).toContain("2021 期中卷 · 第 3 题");
    expect(first.querySelector(".pb-item-source")?.textContent).toContain("另见 2 份");
    expect(row("c").textContent).toContain("已不在题库");
    expect(first.textContent).not.toContain("已不在题库");
    expect(row("m1").classList.contains("is-selected")).toBe(true);
  });

  it("材料组缩进成组、带「阅读材料」标签", async () => {
    await renderList();
    const group = mounted.container.querySelector(".pb-item-group");
    expect(group?.textContent).toContain("阅读材料");
    expect([...(group?.querySelectorAll("[data-question-id]") ?? [])].map((el) => el.getAttribute("data-question-id"))).toEqual([
      "m1",
      "m2",
    ]);
  });

  it("非法分值不派发并标红；合法分值派发 setItemScore", async () => {
    await renderList();
    const input = row("a").querySelector<HTMLInputElement>('input[aria-label="分值"]')!;
    expect(input.step).toBe("0.5");
    expect(input.min).toBe("0");
    expect(input.max).toBe("100");

    await typeInto(input, "101");
    await typeInto(input, "2.3");
    await typeInto(input, "");
    expect(dispatch).not.toHaveBeenCalled();
    expect(input.getAttribute("aria-invalid")).toBe("true");

    await typeInto(input, "7.5");
    expect(dispatch).toHaveBeenCalledWith({ type: "setItemScore", id: "a", score: 7.5 });
    expect(input.getAttribute("aria-invalid")).toBe("false");
  });

  it("上移 / 下移到板块边界禁用；点击派发 moveItem", async () => {
    await renderList();
    expect(buttonByText(row("a"), "上移")?.disabled).toBe(true);
    expect(buttonByText(row("a"), "下移")?.disabled).toBe(false);
    expect(buttonByText(row("c"), "上移")?.disabled).toBe(true);
    expect(buttonByText(row("c"), "下移")?.disabled).toBe(true);
    await click(buttonByText(row("a"), "下移"));
    expect(dispatch).toHaveBeenCalledWith({ type: "moveItem", id: "a", delta: 1 });
  });

  it("板块下拉、移除、点行选中", async () => {
    await renderList();
    await pickOption("所属板块", "解答题", row("a"));
    expect(dispatch).toHaveBeenCalledWith({ type: "setItemSection", id: "a", sectionId: "subjective" });
    await click(buttonByText(row("c"), "移除"));
    expect(dispatch).toHaveBeenCalledWith({ type: "removeItem", id: "c" });

    dispatch.mockClear();
    await click(row("c").querySelector(".pb-item-stem"));
    expect(dispatch).toHaveBeenCalledWith({ type: "selectQuestion", id: "c" });
  });

  it("没有题时给空提示", async () => {
    await mounted.render(
      <ItemList items={[]} questions={{}} sections={sections} selectedQuestionId={null} unavailableIds={new Set()} dispatch={dispatch} />,
    );
    expect(mounted.container.textContent).toContain("已选 0 题");
    expect(mounted.container.textContent).toContain("从左边的题库里加入题目");
  });
});

describe("ItemList 范围徽标（14 D4）", () => {
  it("公共题、校本题在来源行前标「公共」「校本」；私人题不标；卷面（PaperSheet）不受影响", async () => {
    const qs = {
      a: makeBankQuestion({ id: "a", stem: "公共题", visibility: "public" }),
      b: makeBankQuestion({ id: "b", stem: "校本题", visibility: "school" }),
      c: makeBankQuestion({ id: "c", stem: "私人题", visibility: "private" }),
    };
    await mounted.render(
      <ItemList
        items={[
          { questionId: "a", sectionId: "objective", score: 5 },
          { questionId: "b", sectionId: "objective", score: 5 },
          { questionId: "c", sectionId: "objective", score: 5 },
        ]}
        questions={qs}
        sections={sections}
        selectedQuestionId={null}
        unavailableIds={new Set()}
        dispatch={dispatch}
      />,
    );
    expect(row("a").querySelector("[data-origin-badge]")?.textContent).toBe("公共");
    expect(row("b").querySelector("[data-origin-badge]")?.textContent).toBe("校本");
    expect(row("c").querySelector("[data-origin-badge]")).toBeNull();
  });
});
