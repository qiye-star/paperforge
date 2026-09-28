// @vitest-environment happy-dom
/**
 * `QuestionList` 的分组与排序契约（docs/plan/10 §3.1、docs/rebuild/10 §2.4b）。
 *
 * 两条只有"真的渲染"才能观察到：
 *
 * 1. **按节分组**——组的顺序即 `sectionOrder`，每节标题用 `SectionHeader` 渲染、显示本节题数。
 * 2. **节内按一致性等级排序**——`conflict` 最前、`both_agree` 最后；这条完全交给 T14 的
 *    `sortQuestionsByConsistency`，本测试钉的是"列表真的用了它"。
 *
 * 列表 read-only + 派发：`dispatch` 用 `vi.fn()` 观测，`state` 用 T14 的 `initReviewState` 注水。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { domMax } from "motion/react";
import { UiProviders } from "@jianti/ui";

import type { components } from "@jianti/api-client";

import { QuestionList, type QuestionListProps } from "./QuestionList";
import {
  initReviewState,
  reviewReducer,
  type ReviewDocumentPayload,
  type ReviewAction,
  type ReviewState,
} from "./reviewMachine";

type WireQuestion = components["schemas"]["QuestionReviewOut"];
type Agreement = components["schemas"]["ExtractionAgreement"];

const REGION = { x: 8, y: 8, width: 84, height: 36 };

function question(
  id: string,
  sectionId: string,
  number: string,
  agreement: Agreement | null,
): WireQuestion {
  return {
    id,
    documentId: "doc-1",
    sectionId,
    folderId: null,
    visibility: "private",
    number,
    type: "single",
    stem: `第 ${number} 题题干`,
    options: null,
    answer: "A",
    answerSource: null,
    answerStatus: "present",
    analysis: "",
    score: 5,
    pageNumber: 1,
    bbox: REGION,
    regions: [
      { id: `r-${id}`, pageId: "p-1", pageNumber: 1, position: 0, bbox: REGION, source: "manual", part: "question" },
    ],
    assets: [],
    tags: [],
    status: "pending",
    needsHumanReview: false,
    confidence: 0.9,
    agreement,
    fieldDiff: [],
    sources: [],
    mergeOptOut: false,
  };
}

function payload(): ReviewDocumentPayload {
  return {
    document: {
      id: "doc-1",
      name: "2020年数学.pdf",
      mimeType: "application/pdf",
      pageCount: 1,
      status: "reviewing",
      contentKind: "with_answers",
      error: null,
      grade: "高三",
      subject: "数学",
      sourceExamType: null,
      sourceRegion: null,
      sourceSchool: null,
      sourceTextbook: null,
      sourceYear: 2020,
    },
    pages: [{ id: "p-1", pageNumber: 1, width: 700, height: 1000, imageUrl: "u", status: "ready" }],
    sections: [
      {
        id: "s-1",
        label: "一、选择题",
        subject: "数学",
        ordinal: 0,
        isQuestionSection: true,
        subjectNeedsReview: false,
        pageFrom: 1,
        pageTo: 1,
        missingNumbers: [],
        // 故意把 both_agree 放在前面、conflict 放在后面：排序必须把它们翻过来。
        questions: [question("q-1", "s-1", "1", "both_agree"), question("q-2", "s-1", "2", "conflict")],
      },
      {
        id: "s-2",
        label: "二、填空题",
        subject: "数学",
        ordinal: 1,
        isQuestionSection: true,
        subjectNeedsReview: false,
        pageFrom: 1,
        pageTo: 1,
        missingNumbers: [7],
        questions: [question("q-3", "s-2", "3", "text_only"), question("q-4", "s-2", "4", null)],
      },
    ],
    reviewReady: true,
    integrityFailure: null,
    sectionWarnings: [],
    stats: {
      autoIngestCount: 0,
      conflictCount: 1,
      pendingCount: 4,
      questionCount: 4,
      textOnlyCount: 1,
      visionOnlyCount: 0,
      visionSingleCount: 0,
    },
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.clearAllMocks();
});

/** 09c：筛选（SegmentedControl）与选中指示块用 motion，挂载处包 `UiProviders`。 */
function withUi(node: ReactNode) {
  return createElement(UiProviders, { motionFeatures: domMax, children: node });
}

async function render(dispatch: (action: ReviewAction) => void) {
  const state = initReviewState(payload());
  await act(async () => {
    root.render(withUi(createElement(QuestionList, { state, dispatch })));
  });
  return state;
}

describe("QuestionList", () => {
  it("按 sectionOrder 分组，每组标题显示本节题数", async () => {
    await render(vi.fn());

    const groups = container.querySelectorAll<HTMLElement>("[data-section-id]");
    expect(Array.from(groups).map((group) => group.dataset.sectionId)).toEqual(["s-1", "s-2"]);

    const counts = container.querySelectorAll(".section-question-count");
    expect(Array.from(counts).map((node) => node.textContent)).toEqual(["2 题", "2 题"]);
    // 第二节带了服务端缺号——标题上出现 pill。
    expect(container.querySelector('[data-section-id="s-2"] .section-gap-pill')!.textContent).toContain(
      "缺第 7 题",
    );
  });

  it("节内按一致性等级排序：conflict 在前、both_agree 在后", async () => {
    await render(vi.fn());

    const firstGroup = container.querySelector<HTMLElement>('[data-section-id="s-1"]')!;
    const order = Array.from(firstGroup.querySelectorAll(".question-list-item")).map((item) =>
      item.querySelector(".question-number")!.textContent,
    );
    expect(order).toEqual(["2", "1"]); // q-2(conflict) 在 q-1(both_agree) 之前

    // 第二节：text_only(rank 2) 在「无一致性信息」(rank 4) 之前。
    const secondGroup = container.querySelector<HTMLElement>('[data-section-id="s-2"]')!;
    const secondOrder = Array.from(secondGroup.querySelectorAll(".question-list-item")).map((item) =>
      item.querySelector(".question-number")!.textContent,
    );
    expect(secondOrder).toEqual(["3", "4"]);
  });

  it("both_agree 组默认折叠，非 both_agree 题目保持展开", async () => {
    const dispatch = vi.fn();
    await render(dispatch);

    // s-1：q-2(conflict) 直接展开；q-1(both_agree) 收进默认收起的 disclosure。
    const firstGroup = container.querySelector<HTMLElement>('[data-section-id="s-1"]')!;
    const details = firstGroup.querySelector<HTMLDetailsElement>("details.question-list-agreed")!;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false); // 默认折叠
    expect(details.querySelector("summary")!.textContent).toContain("已一致（1）");

    const items = Array.from(firstGroup.querySelectorAll<HTMLElement>(".question-list-item"));
    const number = (item: HTMLElement) => item.querySelector(".question-number")!.textContent;
    // disclosure 之外（保持展开）只有 conflict 的 q-2；q-1 收在 disclosure 里。
    expect(items.filter((item) => !item.closest("details")).map(number)).toEqual(["2"]);
    expect(items.filter((item) => item.closest("details")).map(number)).toEqual(["1"]);

    // 展开后 agree 组里的题目可以正常选中。
    // 改 DOM 的开合会异步派发 toggle（Disclosure 据此同步 state），放进 act 里等它落定。
    await act(async () => {
      details.open = true;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(details.open).toBe(true);
    await act(async () => {
      details.querySelector<HTMLButtonElement>(".question-list-item")!.click();
    });
    expect(dispatch).toHaveBeenCalledWith({ type: "SELECT_QUESTION", questionId: "q-1" });

    // s-2 没有 both_agree 题目 → 不渲染 disclosure。
    const secondGroup = container.querySelector<HTMLElement>('[data-section-id="s-2"]')!;
    expect(secondGroup.querySelector("details.question-list-agreed")).toBeNull();
  });

  it("点击题目派发 SELECT_QUESTION", async () => {
    const dispatch = vi.fn();
    await render(dispatch);

    const first = container.querySelector<HTMLButtonElement>('[data-section-id="s-1"] .question-list-item')!;
    await act(async () => {
      first.click();
    });

    expect(dispatch).toHaveBeenCalledWith({ type: "SELECT_QUESTION", questionId: "q-2" });
  });

  it("改节名派发 RENAME_SECTION", async () => {
    const dispatch = vi.fn();
    await render(dispatch);

    const name = container.querySelector<HTMLInputElement>('[data-section-id="s-1"] .section-name-input')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(name, "一、单项选择");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(dispatch).toHaveBeenCalledWith({
      type: "RENAME_SECTION",
      sectionId: "s-1",
      label: "一、单项选择",
    });
  });
});

// ---------------------------------------------------------------------------
// docs/rebuild/10d §二.2 / §二.5 / §四
// ---------------------------------------------------------------------------

async function renderState(
  state: ReviewState,
  dispatch: (action: ReviewAction) => void = vi.fn(),
  extra: Partial<QuestionListProps> = {},
) {
  await act(async () => {
    root.render(withUi(createElement(QuestionList, { state, dispatch, ...extra })));
  });
}

/** q-3 被一条诊断引用；另一条诊断不指向任何题（不影响「有诊断」计数）。 */
function withDiagnostics(): ReviewState {
  const value = payload();
  value.diagnostics = [
    {
      kind: "vision_extra",
      sectionId: "s-2",
      sectionLabel: "二、填空题",
      number: "3",
      pageNumber: 1,
      y: null,
      text: "",
      questionId: "q-3",
    },
    {
      kind: "page_without_boxes",
      sectionId: null,
      sectionLabel: null,
      number: null,
      pageNumber: 1,
      y: null,
      text: "",
      questionId: null,
    },
  ];
  return initReviewState(value);
}

function visibleNumbers(): string[] {
  return Array.from(container.querySelectorAll(".question-list-item .question-number")).map(
    (node) => node.textContent ?? "",
  );
}

describe("QuestionList · 10d 筛选", () => {
  it("筛选条：全部 / 待审 / 冲突 / 有诊断 各带计数，点一下派发 SET_LIST_FILTER", async () => {
    const dispatch = vi.fn();
    await renderState(withDiagnostics(), dispatch);

    const chips = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-list-filter]"));
    expect(chips.map((chip) => chip.textContent)).toEqual(["全部4", "待审4", "冲突1", "有诊断1"]);
    // 09c：SegmentedControl（role=tablist）——选中态从 aria-pressed 改为 aria-selected。
    expect(chips[0]!.getAttribute("aria-selected")).toBe("true");
    expect(chips[2]!.getAttribute("aria-selected")).toBe("false");

    await act(async () => {
      chips[2]!.click();
    });
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_LIST_FILTER", filter: "conflict" });
  });

  it("筛选后只渲染命中的题，没有命中的节整节不显示；列表项标出有诊断的题", async () => {
    const base = withDiagnostics();
    await renderState(reviewReducer(base, { type: "SET_LIST_FILTER", filter: "conflict" }));
    expect(visibleNumbers()).toEqual(["2"]);
    expect(Array.from(container.querySelectorAll<HTMLElement>("[data-section-id]")).map((group) => group.dataset.sectionId)).toEqual(["s-1"]);
    // 节标题的题数仍是本节总数。
    expect(container.querySelector(".section-question-count")!.textContent).toBe("2 题");

    await renderState(reviewReducer(base, { type: "SET_LIST_FILTER", filter: "diagnosed" }));
    expect(visibleNumbers()).toEqual(["3"]);
    const item = container.querySelector<HTMLElement>('.question-list-item[data-question-id="q-3"]')!;
    expect(item.hasAttribute("data-diagnosed")).toBe(true);
    expect(item.querySelector(".question-list-diag")).not.toBeNull();
  });

  it("筛选为空时给一句提示", async () => {
    const approvedAll = initReviewState(
      (() => {
        const value = payload();
        for (const section of value.sections) for (const question of section.questions) question.status = "approved";
        return value;
      })(),
    );
    await renderState(reviewReducer(approvedAll, { type: "SET_LIST_FILTER", filter: "pending" }));
    expect(visibleNumbers()).toEqual([]);
    expect(container.querySelector(".question-list-filter-empty")!.textContent).toBe("没有「待审」的题目");
  });
});

describe("QuestionList · 10d 定位与反向同步", () => {
  let scrollIntoView: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: scrollIntoView,
    });
  });

  it("传了 onSelectQuestion 时点题走它（容器的 revealQuestion），不再直接派发", async () => {
    const dispatch = vi.fn();
    const onSelectQuestion = vi.fn();
    await renderState(initReviewState(payload()), dispatch, { onSelectQuestion });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.question-list-item[data-question-id="q-3"]')!.click();
    });
    expect(onSelectQuestion).toHaveBeenCalledWith("q-3");
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "SELECT_QUESTION" }));
  });

  it("选中项变了就把列表项滚到可见（block: nearest）", async () => {
    const base = initReviewState(payload());
    await renderState(base);
    scrollIntoView.mockClear();
    await renderState(reviewReducer(base, { type: "SELECT_QUESTION", questionId: "q-4" }));
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    expect((scrollIntoView.mock.contexts[0] as HTMLElement).dataset.questionId).toBe("q-4");
  });

  it("切进「已一致」折叠组时自动展开；首屏哪怕选中项在组里也照旧默认折叠", async () => {
    const base = initReviewState(payload()); // 选中 q-1（both_agree，在折叠组里）
    await renderState(base);
    const details = () => container.querySelector<HTMLDetailsElement>("details.question-list-agreed")!;
    expect(details().open).toBe(false);

    const away = reviewReducer(base, { type: "SELECT_QUESTION", questionId: "q-2" });
    await renderState(away);
    expect(details().open).toBe(false);
    await renderState(reviewReducer(away, { type: "SELECT_QUESTION", questionId: "q-1" }));
    expect(details().open).toBe(true);
    // 选中移出去之后不会被自动合上。
    await renderState(reviewReducer(away, { type: "SELECT_QUESTION", questionId: "q-3" }));
    expect(details().open).toBe(true);
  });
});

describe("QuestionList · 10d §四 学科待确认", () => {
  function flagged(): ReviewState {
    const value = payload();
    value.sections[0]!.subjectNeedsReview = true;
    return initReviewState(value);
  }

  it("节标题挂「学科待确认」，点它回调 onConfirmSectionSubject(节 id)", async () => {
    const onConfirmSectionSubject = vi.fn();
    await renderState(flagged(), vi.fn(), { onConfirmSectionSubject });
    const badge = container.querySelector<HTMLButtonElement>('[data-section-id="s-1"] button[data-subject-review]')!;
    expect(badge.textContent).toContain("学科待确认");
    expect(container.querySelector('[data-section-id="s-2"] [data-subject-review]')).toBeNull();
    await act(async () => {
      badge.click();
    });
    expect(onConfirmSectionSubject).toHaveBeenCalledWith("s-1");
  });

  it("不传回调时徽标只作提示（不是按钮）", async () => {
    await renderState(flagged());
    const badge = container.querySelector<HTMLElement>("[data-subject-review]")!;
    expect(badge.tagName).toBe("SPAN");
  });
});

describe("QuestionList · 10d §三 共用材料分组", () => {
  function withMaterial(): ReviewState {
    const value = payload();
    // s-2：q-3(text_only)、q-4(无一致性) 共用一则材料，成员顺序 q-4 在前。
    value.sections[1]!.materials = [
      {
        id: "m-1",
        sectionId: "s-2",
        ordinal: 0,
        content: "阅读下面的材料，\n完成第 3、4 题。材料很长很长很长很长很长很长很长",
        pageNumber: 1,
        regions: [{ pageNumber: 1, bbox: { x: 8, y: 50, width: 84, height: 10 } }],
        origin: "leading",
        questionIds: ["q-4", "q-3"],
      },
    ];
    return initReviewState(value);
  }

  it("材料是节标题下一级的分组头：「共用材料」+ 一行摘要 + 成员数，成员缩进在它下面、按材料顺序", async () => {
    await renderState(withMaterial());
    const group = container.querySelector<HTMLElement>('[data-section-id="s-2"] [data-material-id="m-1"]')!;
    const head = group.querySelector<HTMLButtonElement>("[data-material-head]")!;
    expect(head.querySelector(".question-list-material-tag")!.textContent).toBe("共用材料");
    expect(head.querySelector(".question-list-material-excerpt")!.textContent).toBe(
      "阅读下面的材料， 完成第 3、4 题。材料很长很…", // 换行压成空格，截到 24 字
    );
    expect(head.querySelector("small")!.textContent).toBe("2 题");
    const members = Array.from(group.querySelectorAll<HTMLElement>(".question-list-material-members .question-list-item"));
    expect(members.map((item) => item.dataset.questionId)).toEqual(["q-4", "q-3"]);
    // 成员不再重复出现在普通题里。
    expect(container.querySelectorAll('.question-list-item[data-question-id="q-3"]')).toHaveLength(1);
  });

  it("点材料头：有 onSelectMaterial 走它，否则派发 SELECT_MATERIAL；选中材料时题目项不再高亮", async () => {
    const dispatch = vi.fn();
    const onSelectMaterial = vi.fn();
    const state = withMaterial();
    await renderState(state, dispatch, { onSelectMaterial });
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-material-head]")!.click();
    });
    expect(onSelectMaterial).toHaveBeenCalledWith("m-1");

    await renderState(state, dispatch);
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-material-head]")!.click();
    });
    expect(dispatch).toHaveBeenCalledWith({ type: "SELECT_MATERIAL", materialId: "m-1" });

    await renderState(reviewReducer(state, { type: "SELECT_MATERIAL", materialId: "m-1" }), dispatch);
    expect(container.querySelector('[data-material-id="m-1"]')!.classList.contains("active")).toBe(true);
    expect(container.querySelector("[data-material-head]")!.getAttribute("aria-current")).toBe("true");
    expect(container.querySelector(".question-list-item.active")).toBeNull();
  });
});

describe("QuestionList · 10e §八.2.1 左栏「题图绑定」", () => {
  type WireLoose = components["schemas"]["LooseImageOut"];

  function loose(overrides: Partial<WireLoose> & Pick<WireLoose, "id">): WireLoose {
    return {
      pageNumber: 1,
      bbox: { x: 10, y: 50, width: 40, height: 8 },
      status: "pending",
      reason: "after_answer",
      candidates: [],
      boundQuestionId: null,
      boundMaterialId: null,
      boundAssetId: null,
      ...overrides,
    };
  }

  /** 第 1 页三张（已忽略 / 待绑定 / 绑到 q-3），第 2 页一张绑成材料 m-1（成员 q-3、q-4）的图。 */
  function withLooseImages(): ReviewState {
    const value = payload();
    value.pages.push({ id: "p-2", pageNumber: 2, width: 700, height: 1000, imageUrl: "u2", status: "ready" });
    value.sections[1]!.materials = [
      {
        id: "m-1",
        sectionId: "s-2",
        ordinal: 0,
        content: "",
        pageNumber: 2,
        regions: [],
        origin: "manual",
        questionIds: ["q-3", "q-4"],
      },
    ];
    value.looseImages = [
      loose({ id: "li-m", pageNumber: 2, bbox: { x: 10, y: 10, width: 40, height: 8 }, status: "bound", boundMaterialId: "m-1", boundAssetId: "ma-1" }),
      loose({ id: "li-p", pageNumber: 1, bbox: { x: 10, y: 60, width: 40, height: 8 } }),
      loose({ id: "li-i", pageNumber: 1, bbox: { x: 10, y: 5, width: 40, height: 8 }, status: "ignored" }),
      loose({ id: "li-q", pageNumber: 1, bbox: { x: 10, y: 80, width: 40, height: 8 }, status: "bound", boundQuestionId: "q-3", boundAssetId: "a-3" }),
    ];
    return initReviewState(value);
  }

  const rows = () => Array.from(container.querySelectorAll<HTMLButtonElement>("[data-loose-rail-item]"));

  it("在题目列表上方：标题「题图绑定」带待绑定数；按页 × 自上而下列出全部三种状态，已绑定写出连到哪几道题", async () => {
    await renderState(withLooseImages());
    const rail = container.querySelector<HTMLDetailsElement>('details[data-disclosure="loose-rail"]')!;
    // 在「本卷题目」标题之前。
    expect(rail.compareDocumentPosition(container.querySelector(".rail-title")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(rail.querySelector("summary")!.textContent).toBe("题图绑定1");
    expect(rail.querySelector<HTMLElement>("[data-loose-rail-pending]")!.dataset.looseRailPending).toBe("1");
    // 还有待绑定的 → 默认展开。
    expect(rail.open).toBe(true);
    expect(rows().map((row) => [row.dataset.looseRailItem, row.dataset.looseRailStatus, row.textContent])).toEqual([
      ["li-i", "ignored", "第 1 页 · 已忽略"],
      ["li-p", "pending", "第 1 页 · 待绑定"],
      ["li-q", "bound", "第 1 页 → 第 3 题"],
      ["li-m", "bound", "第 2 页 → 第 3、4 题共用材料"],
    ]);
    expect(rows()[1]!.classList.contains("status-pending")).toBe(true);
    // 不复用题目列表的钩子（反向同步按它们找元素）。
    expect(rail.querySelector("[data-question-id], [data-material-head]")).toBeNull();
  });

  it("点一条：有 onSelectLooseImage 走它（容器的 revealLooseImage），否则派发 SELECT_LOOSE_IMAGE", async () => {
    const dispatch = vi.fn();
    const onSelectLooseImage = vi.fn();
    const state = withLooseImages();
    await renderState(state, dispatch, { onSelectLooseImage });
    await act(async () => {
      rows()[1]!.click();
    });
    expect(onSelectLooseImage).toHaveBeenCalledWith("li-p");
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "SELECT_LOOSE_IMAGE" }));

    await renderState(state, dispatch);
    await act(async () => {
      rows()[3]!.click();
    });
    expect(dispatch).toHaveBeenCalledWith({ type: "SELECT_LOOSE_IMAGE", looseImageId: "li-m" });
  });

  it("面板开着的那张加亮、题目项不再高亮；全部处理完时默认收起、计数变成 0；从别处打开面板时自己展开并滚到那一行", async () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, writable: true, value: scrollIntoView });
    const value = payload();
    value.looseImages = [loose({ id: "li-i", status: "ignored" }), loose({ id: "li-q", status: "bound", boundQuestionId: "q-3" })];
    const base = initReviewState(value);
    await renderState(base);
    const rail = () => container.querySelector<HTMLDetailsElement>('details[data-disclosure="loose-rail"]')!;
    expect(rail().open).toBe(false);
    expect(rail().querySelector(".loose-rail-count")!.classList.contains("clear")).toBe(true);
    expect(container.querySelector(".question-list-item.active")).not.toBeNull();

    scrollIntoView.mockClear();
    await renderState(reviewReducer(base, { type: "SELECT_LOOSE_IMAGE", looseImageId: "li-q" }));
    expect(rail().open).toBe(true);
    const row = container.querySelector<HTMLElement>('[data-loose-rail-item="li-q"]')!;
    expect(row.classList.contains("active")).toBe(true);
    expect(row.getAttribute("aria-current")).toBe("true");
    expect(container.querySelector(".question-list-item.active")).toBeNull();
    expect((scrollIntoView.mock.contexts.at(-1) as HTMLElement).dataset.looseRailItem).toBe("li-q");
  });

  it("本卷没有待绑定图片：整段不渲染", async () => {
    await renderState(initReviewState(payload()));
    expect(container.querySelector('[data-disclosure="loose-rail"]')).toBeNull();
    expect(container.querySelector("[data-loose-rail-item]")).toBeNull();
  });
});

describe("QuestionList · 10f §六 合并小标记", () => {
  const SOURCE = {
    questionId: "q-old",
    documentId: "doc-old",
    documentName: "2021答案.pdf",
    sectionLabel: "数学部分",
    number: "2",
    uploadedAt: "2026-09-27T02:49:00Z",
    sourceRemoved: false,
    origin: "original" as const,
    generatedFrom: null,
    hasAnswer: true,
  };

  it("入库后会合并的题标「合并」、已在组里的题标「已合并」，其余（含标过不合并的）不标", async () => {
    const value = payload();
    const [first, second] = value.sections;
    first!.questions[1]!.mergeTarget = {
      questionId: "q-old",
      source: SOURCE,
      hasAnswer: true,
      displayAfterMerge: "existing",
    };
    second!.questions[0]!.merge = {
      groupId: "g-1",
      mainQuestionId: "q-old",
      isMain: false,
      pinned: false,
      answersDisagree: false,
    };
    second!.questions[1]!.mergeOptOut = true;
    await renderState(initReviewState(value));

    const badge = (id: string) =>
      container.querySelector(`.question-list-item[data-question-id="${id}"] [data-merge-badge]`);
    expect(badge("q-2")!.textContent).toBe("合并");
    expect(badge("q-2")!.getAttribute("data-merge-badge")).toBe("target");
    expect(badge("q-3")!.textContent).toBe("已合并");
    expect(badge("q-3")!.getAttribute("data-merge-badge")).toBe("merged");
    expect(badge("q-1")).toBeNull();
    expect(badge("q-4")).toBeNull();
    // 小标记在类型那一行里、靠右，不挤掉题型文字。
    expect(container.querySelector('.question-list-item[data-question-id="q-2"] strong')!.textContent).toBe("单选题合并");
  });
});
