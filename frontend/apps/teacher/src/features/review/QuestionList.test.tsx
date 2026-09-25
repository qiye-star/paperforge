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
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import type { components } from "@jianti/api-client";

import { QuestionList } from "./QuestionList";
import { initReviewState, type ReviewDocumentPayload, type ReviewAction } from "./reviewMachine";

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
    regions: [{ id: `r-${id}`, pageId: "p-1", pageNumber: 1, position: 0, bbox: REGION }],
    assets: [],
    tags: [],
    status: "pending",
    needsHumanReview: false,
    confidence: 0.9,
    agreement,
    fieldDiff: [],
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

async function render(dispatch: (action: ReviewAction) => void) {
  const state = initReviewState(payload());
  await act(async () => {
    root.render(createElement(QuestionList, { state, dispatch }));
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
    details.open = true;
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
