// @vitest-environment happy-dom
/**
 * `QuestionGrid`（docs/rebuild/11 Task 14）的展示契约：视图切换、分页导航（上一页/第 p / n 页/下一页）、
 * 空状态文案（按 `emptyReason`）、页全选回调（含「已全选当前页 → 再点取消」）、逐题回调转发（选择/展开/生成变式/选中整组/
 * 设为主版本/拆开都原样带上 questionId 传给容器）。
 *
 * 挂载/点击走共享的 `features/settings/shared/domTestUtils.ts`（同 `FolderTree.test.tsx`/
 * `TeacherProfileDialog.test.tsx` 的手法）；`MemoryRouter` 包装仍需本地做——`QuestionCard`
 * 内部用了 `react-router` 的 `Link`（编辑/去补录答案/来源行），domTestUtils 不掺路由。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { MemoryRouter } from "react-router";

import { buttonByText, click, createMount, type Mounted } from "../settings/shared/domTestUtils";
import { QuestionGrid, type BankQuestionOut, type Pagination, type QuestionGridProps } from "./QuestionGrid";

let mounted: Mounted;

beforeEach(() => {
  mounted = createMount();
});

afterEach(async () => {
  await mounted.unmount();
  vi.restoreAllMocks();
});

function question(id: string, number: string): BankQuestionOut {
  return {
    id,
    documentId: "doc-1",
    sectionId: "section-1",
    number,
    type: "single",
    stem: `${number}. 题干 ${id}`,
    options: null,
    answer: "",
    analysis: "",
    answerStatus: "present",
    pageNumber: 1,
    bbox: null,
    status: "approved",
    needsHumanReview: false,
    confidence: 0.9,
    score: 5,
    visibility: "private",
    folderId: null,
    tags: [],
    sources: [
      {
        questionId: id,
        documentId: "doc-1",
        documentName: "2021答案.pdf",
        sectionLabel: "数学部分",
        number,
        uploadedAt: new Date(2026, 8, 27, 10, 49).toISOString(),
        sourceRemoved: false,
        origin: "original",
        generatedFrom: null,
        hasAnswer: true,
      },
    ],
    merge: null,
    mergeOptOut: false,
    document: {
      documentId: "doc-1",
      documentName: "2021答案.pdf",
      subject: "数学",
      grade: "高一",
      year: 2021,
      examType: "期中",
      region: "华东",
      textbook: "人教版",
      school: "一中",
      origin: "original",
      sourceRemoved: false,
    },
    assets: [],
    material: null,
    isVariation: false,
    variation: null,
    variationBlockedReason: null,
  };
}

function pagination(over: Partial<Pagination> = {}): Pagination {
  return { page: 1, pageSize: 30, total: 2, pageCount: 1, ...over };
}

function props(over: Partial<QuestionGridProps> = {}): QuestionGridProps {
  return {
    items: [question("q-1", "1"), question("q-2", "2")],
    view: "list",
    selectedIds: new Set(),
    expandedIds: new Set(),
    onToggleSelect: vi.fn(),
    onToggleSelectPage: vi.fn(),
    onToggleExpand: vi.fn(),
    onGenerateVariation: vi.fn(),
    onSelectGroup: vi.fn(),
    onSetMain: vi.fn(),
    onOptOut: vi.fn(),
    isFetching: false,
    pagination: pagination(),
    onPageChange: vi.fn(),
    ...over,
  };
}

async function render(value: QuestionGridProps): Promise<void> {
  await mounted.render(createElement(MemoryRouter, { initialEntries: ["/bank"] }, createElement(QuestionGrid, value)));
}

describe("QuestionGrid 视图与列表", () => {
  it("view = list / tiles 决定 .question-cards 上的类名", async () => {
    await render(props({ view: "list" }));
    expect(mounted.container.querySelector(".question-cards")!.className).toContain("list");
    await render(props({ view: "tiles" }));
    expect(mounted.container.querySelector(".question-cards")!.className).toContain("tiles");
  });

  it("渲染每一道题的题卡（按 items 顺序）", async () => {
    await render(props());
    const cards = mounted.container.querySelectorAll("[data-question-card]");
    expect(Array.from(cards).map((card) => card.getAttribute("data-question-card"))).toEqual(["q-1", "q-2"]);
  });

  it("空状态默认（emptyReason 缺省 = filtered）：「没有符合条件的题目」，不说「文件夹」", async () => {
    await render(props({ items: [] }));
    const empty = mounted.container.querySelector(".empty-state")!;
    expect(empty.textContent).toContain("没有符合条件的题目");
    expect(empty.textContent).not.toContain("文件夹");
  });

  it("空状态按 emptyReason：folder →「这个文件夹还是空的」，unfiled →「没有未分类的题目」", async () => {
    await render(props({ items: [], emptyReason: "folder" }));
    expect(mounted.container.querySelector(".empty-state")!.textContent).toContain("这个文件夹还是空的");
    await render(props({ items: [], emptyReason: "unfiled" }));
    expect(mounted.container.querySelector(".empty-state")!.textContent).toContain("没有未分类的题目");
  });

  it("查询中不显示空状态（即使 items 为空）", async () => {
    await render(props({ items: [], isFetching: true }));
    expect(mounted.container.querySelector(".empty-state")).toBeNull();
  });
});

describe("QuestionGrid 分页", () => {
  it("只有一页时不显示分页导航", async () => {
    await render(props({ pagination: pagination({ pageCount: 1 }) }));
    expect(mounted.container.querySelector(".bank-pagination")).toBeNull();
  });

  it("多页时显示「上一页 / 第 p / n 页 / 下一页」，首页禁用上一页、末页禁用下一页", async () => {
    const value = props({ pagination: pagination({ page: 1, pageCount: 3, total: 90 }) });
    await render(value);
    const nav = mounted.container.querySelector(".bank-pagination")!;
    const prev = buttonByText(nav, "上一页")!;
    const next = buttonByText(nav, "下一页")!;
    expect(nav.querySelector("span")!.textContent).toBe("第 1 / 3 页");
    expect(prev.disabled).toBe(true);
    expect(next.disabled).toBe(false);

    await click(next);
    expect(value.onPageChange).toHaveBeenCalledWith(2);
  });

  it("末页禁用下一页，点上一页回传 page - 1", async () => {
    const value = props({ pagination: pagination({ page: 3, pageCount: 3, total: 90 }) });
    await render(value);
    const nav = mounted.container.querySelector(".bank-pagination")!;
    const prev = buttonByText(nav, "上一页")!;
    const next = buttonByText(nav, "下一页")!;
    expect(next.disabled).toBe(true);
    await click(prev);
    expect(value.onPageChange).toHaveBeenCalledWith(2);
  });

  it("查询中分页按钮也禁用", async () => {
    await render(props({ pagination: pagination({ page: 2, pageCount: 3, total: 90 }), isFetching: true }));
    const buttons = Array.from(mounted.container.querySelectorAll<HTMLButtonElement>(".bank-pagination button"));
    expect(buttons.every((button) => button.disabled)).toBe(true);
  });
});

describe("QuestionGrid 页全选", () => {
  it("当前页未全选时点击触发 onToggleSelectPage；已全选时按钮带 active 类", async () => {
    const value = props({ selectedIds: new Set() });
    await render(value);
    const selectAll = mounted.container.querySelector<HTMLButtonElement>(".bank-list-head button")!;
    expect(selectAll.className).not.toContain("active");
    await click(selectAll);
    expect(value.onToggleSelectPage).toHaveBeenCalledTimes(1);

    await render(props({ selectedIds: new Set(["q-1", "q-2"]) }));
    expect(mounted.container.querySelector(".bank-list-head button")!.className).toContain("active");
  });

  it("没有题目时页全选按钮禁用", async () => {
    await render(props({ items: [] }));
    expect(mounted.container.querySelector<HTMLButtonElement>(".bank-list-head button")!.disabled).toBe(true);
  });

  it("查询中显示「查询中…」，否则显示总数", async () => {
    await render(props({ isFetching: true }));
    expect(mounted.container.querySelector(".bank-list-head span")!.textContent).toContain("查询中");
    await render(props({ isFetching: false, pagination: pagination({ total: 42 }) }));
    expect(mounted.container.querySelector(".bank-list-head span")!.textContent).toBe("42 道题");
  });
});

describe("QuestionGrid 逐题回调转发", () => {
  it("onToggleSelect/onToggleExpand/onGenerateVariation 都带对应的 questionId", async () => {
    const value = props();
    await render(value);
    const firstCard = mounted.container.querySelector('[data-question-card="q-1"]')!;
    await click(firstCard.querySelector(".question-check"));
    expect(value.onToggleSelect).toHaveBeenCalledWith("q-1");

    await click(firstCard.querySelector(".question-stem"));
    expect(value.onToggleExpand).toHaveBeenCalledWith("q-1");

    await click(firstCard.querySelector(".question-actions .row-action"));
    expect(value.onGenerateVariation).toHaveBeenCalledWith("q-1");
  });

  it("selectedIds/expandedIds 控制每张题卡的选中/展开态", async () => {
    await render(props({ selectedIds: new Set(["q-2"]), expandedIds: new Set(["q-1"]) }));
    const first = mounted.container.querySelector('[data-question-card="q-1"]')!;
    const second = mounted.container.querySelector('[data-question-card="q-2"]')!;
    expect(first.className).not.toContain("selected");
    expect(first.className).toContain("expanded");
    expect(second.className).toContain("selected");
    expect(second.className).not.toContain("expanded");
  });

  it("onSetMain/onOptOut 透传给题卡（多来源时才看得到按钮）", async () => {
    const merged: BankQuestionOut = {
      ...question("q-1", "1"),
      sources: [
        question("q-1", "1").sources![0]!,
        {
          questionId: "q-other",
          documentId: "doc-2",
          documentName: "2021试卷.pdf",
          sectionLabel: "数学部分",
          number: "1",
          uploadedAt: new Date(2026, 8, 27, 10, 49).toISOString(),
          sourceRemoved: false,
          origin: "original",
          generatedFrom: null,
          hasAnswer: true,
        },
      ],
      merge: { groupId: "g-1", mainQuestionId: "q-1", isMain: true, pinned: false, answersDisagree: false },
    };
    const value = props({ items: [merged] });
    await render(value);
    await click(mounted.container.querySelector("[data-question-source-toggle]"));
    await click(mounted.container.querySelector('[data-source-set-main="q-other"]'));
    expect(value.onSetMain).toHaveBeenCalledWith("q-other");
  });
});
