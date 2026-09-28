// @vitest-environment happy-dom
/**
 * 组卷左栏「从题库添加」（Task 12，R17）——Approach A：mock `useBankOverview`，断言检索参数带的是**试卷自己的**
 * 学科 / 学段（不是外壳教学范围）、220ms 防抖、筛选变化回到第 1 页；紧凑行的「加入试卷」「已在试卷中」「阅读材料」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pickOption } from "@jianti/ui/test-utils";
import { act } from "react";

import type { BankFilters, BankOverview } from "@jianti/api-client";

import { buttonByText, click, createMount, typeInto, type Mounted } from "../settings/shared/domTestUtils";
import { makeBankMaterial, makeBankQuestion } from "./paperFixtures";
import { QuestionPicker } from "./QuestionPicker";

const h = vi.hoisted(() => ({ filters: [] as BankFilters[], data: undefined as BankOverview | undefined }));

vi.mock("@jianti/api-client", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@jianti/api-client");
  return {
    ...actual,
    useBankOverview: (filters: BankFilters) => {
      h.filters.push(filters);
      return { data: h.data, isLoading: false, isError: false, isPlaceholderData: false, refetch: vi.fn() };
    },
  };
});

function overview(over: Partial<BankOverview> = {}): BankOverview {
  return {
    items: [
      makeBankQuestion({ id: "q-1", stem: "1. 已经选了的题" }),
      makeBankQuestion({ id: "q-2", stem: "还没选的题", type: "fill" }),
      makeBankQuestion({ id: "q-3", stem: "带材料的小题", material: makeBankMaterial({ id: "m", memberQuestionIds: ["q-3"] }) }),
    ],
    pagination: { page: 1, pageCount: 3, pageSize: 30, total: 70 },
    stats: { approved: 70, papers: 0, total: 70, withAssets: 0 },
    tags: ["词汇"],
    sources: [],
    folders: [],
    facets: { grades: [], regions: [], textbooks: [] },
    profile: { region: "", textbook: "", grades: [] },
    ...over,
  };
}

let mounted: Mounted;
let onAdd: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  mounted = createMount();
  h.filters = [];
  h.data = overview();
  onAdd = vi.fn();
});

afterEach(async () => {
  await mounted.unmount();
  vi.useRealTimers();
});

async function renderPicker() {
  await mounted.render(<QuestionPicker subject="英语" stage="high" inPaperIds={new Set(["q-1"])} onAdd={onAdd} />);
}

function lastFilters(): BankFilters {
  return h.filters[h.filters.length - 1]!;
}

function pick(id: string): HTMLElement {
  return mounted.container.querySelector<HTMLElement>(`[data-question-id="${id}"]`)!;
}

describe("QuestionPicker", () => {
  it("检索参数带试卷自己的学科 / 学段；顶部显示这个范围", async () => {
    await renderPicker();
    expect(lastFilters()).toMatchObject({ subject: "英语", stage: "high", page: 1 });
    expect(mounted.container.textContent).toContain("高中 · 英语");
  });

  it("紧凑行：题型、去题号的两行题干、「已在试卷中」/「加入试卷」、「阅读材料」", async () => {
    await renderPicker();
    expect(pick("q-1").textContent).toContain("单选题");
    expect(pick("q-1").querySelector(".pb-pick-stem")?.textContent).toBe("已经选了的题");
    expect(pick("q-1").textContent).toContain("已在试卷中");
    expect(buttonByText(pick("q-1"), "加入试卷")).toBeUndefined();
    expect(pick("q-2").textContent).toContain("填空题");
    expect(pick("q-3").textContent).toContain("阅读材料");

    await click(buttonByText(pick("q-2"), "加入试卷"));
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ id: "q-2" }));
  });

  it("关键词 220ms 防抖后才进参数；题型筛选回到第 1 页；翻页", async () => {
    await renderPicker();
    await click(buttonByText(mounted.container, "下一页"));
    expect(lastFilters().page).toBe(2);

    await typeInto(mounted.container.querySelector(".search-box input"), "函数");
    expect(lastFilters().q).toBeUndefined();
    await act(async () => {
      vi.advanceTimersByTime(220);
    });
    expect(lastFilters()).toMatchObject({ q: "函数", page: 1, subject: "英语", stage: "high" });

    await click(buttonByText(mounted.container, "下一页"));
    // 09c：检索栏的题型筛选换成 `@jianti/ui` 的 Select（pill），按选项文字选。
    // 下拉的开合动画走 requestAnimationFrame，假时钟下不会前进：防抖已经验完，这里换回真时钟。
    vi.useRealTimers();
    await pickOption("题型", "填空题", mounted.container);
    expect(lastFilters()).toMatchObject({ type: "fill", page: 1 });
  });

  it("没有结果时给空提示", async () => {
    h.data = overview({ items: [], pagination: { page: 1, pageCount: 0, pageSize: 30, total: 0 } });
    await renderPicker();
    expect(mounted.container.textContent).toContain("没有符合条件的题目");
  });
});
