// @vitest-environment happy-dom
/**
 * `MissingCheckBar`（docs/rebuild/10d §二.4）的计数与定位契约：
 *
 * 1. 一行计数：缺号（`sectionGaps` 的缺号个数）+ 四类诊断，零项不显示；全为零只写「未发现问题」、不可展开。
 * 2. 点开是清单；点一条就定位：带 `questionId` → `onRevealQuestion`；不带 → `onRevealPoint(页, y)`；
 *    缺号 → 本节「最近一题」（题号小于缺号的最大者），本节没题 → 本节起始页页首。
 * 3. 文案由 kind + 字段拼（`text` 只作证据行原样引出）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import type { components } from "@jianti/api-client";

import { MissingCheckBar } from "./MissingCheckBar";
import { initReviewState, reviewReducer, type ReviewDiagnostic, type ReviewDocumentPayload } from "./reviewMachine";

type WireQuestion = components["schemas"]["QuestionReviewOut"];
type WireSection = components["schemas"]["DocumentSectionReviewOut"];

const REGION = { x: 8, y: 8, width: 84, height: 20 };

function question(id: string, sectionId: string, number: string, pageNumber = 1): WireQuestion {
  return {
    id,
    documentId: "doc-1",
    sectionId,
    folderId: null,
    visibility: "private",
    number,
    type: "single",
    stem: `第 ${number} 题`,
    options: null,
    answer: "A",
    answerSource: null,
    answerStatus: "present",
    analysis: "",
    score: 5,
    pageNumber,
    bbox: REGION,
    regions: [
      {
        id: `r-${id}`,
        pageId: `p-${pageNumber}`,
        pageNumber,
        position: 0,
        bbox: REGION,
        source: "auto_text",
        part: "question",
      },
    ],
    assets: [],
    tags: [],
    status: "pending",
    needsHumanReview: false,
    confidence: 0.9,
    agreement: "both_agree",
    fieldDiff: [],
    sources: [],
    mergeOptOut: false,
  };
}

function section(id: string, label: string, questions: WireQuestion[], pageFrom: number | null = 1): WireSection {
  return {
    id,
    label,
    subject: "数学",
    ordinal: 0,
    isQuestionSection: true,
    subjectNeedsReview: false,
    pageFrom,
    pageTo: 3,
    missingNumbers: [],
    questions,
  };
}

function diagnostic(overrides: Partial<ReviewDiagnostic> & Pick<ReviewDiagnostic, "kind">): ReviewDiagnostic {
  return {
    sectionId: null,
    sectionLabel: null,
    number: null,
    pageNumber: 1,
    y: null,
    text: "",
    questionId: null,
    ...overrides,
  };
}

function payload(overrides: Partial<ReviewDocumentPayload> = {}): ReviewDocumentPayload {
  return {
    document: {
      id: "doc-1",
      name: "2023答案.pdf",
      mimeType: "application/pdf",
      pageCount: 3,
      status: "reviewing",
      contentKind: "with_answers",
      error: null,
      grade: "高三",
      subject: "数学",
      sourceExamType: null,
      sourceRegion: null,
      sourceSchool: null,
      sourceTextbook: null,
      sourceYear: 2023,
    },
    pages: [1, 2, 3].map((pageNumber) => ({
      id: `p-${pageNumber}`,
      pageNumber,
      width: 700,
      height: 1000,
      imageUrl: `u${pageNumber}`,
      status: "ready",
    })),
    sections: [
      section("s-1", "一、选择题", [question("q-1", "s-1", "1"), question("q-2", "s-1", "2"), question("q-4", "s-1", "4", 2)]),
      section("s-2", "二、填空题", [], 3),
    ],
    reviewReady: true,
    integrityFailure: null,
    sectionWarnings: [],
    stats: {
      autoIngestCount: 0,
      conflictCount: 0,
      pendingCount: 3,
      questionCount: 3,
      textOnlyCount: 0,
      visionOnlyCount: 0,
      visionSingleCount: 0,
    },
    ...overrides,
  };
}

/** 各类都有：缺号 2（s-1 缺 3、s-2 缺 1）、吞题 1、漏识别 1、视觉补报 3、无框页 1。 */
function busyPayload(): ReviewDocumentPayload {
  return payload({
    sectionWarnings: [
      { sectionId: "s-1", missingNumbers: [3] },
      { sectionId: "s-2", missingNumbers: [1] },
    ],
    diagnostics: [
      diagnostic({ kind: "page_without_boxes", pageNumber: 3 }),
      diagnostic({
        kind: "swallowed_question",
        sectionId: "s-1",
        sectionLabel: "一、选择题",
        number: "2",
        pageNumber: 1,
        y: 40,
        text: "【答案】C  3. 下列函数中……",
        questionId: "q-2",
      }),
      diagnostic({
        kind: "unrecognized_anchor",
        sectionId: "s-1",
        sectionLabel: "一、选择题",
        number: "3",
        pageNumber: 2,
        y: 12.5,
        text: "3．已知集合 A={x|x>1}",
      }),
      diagnostic({ kind: "vision_extra", number: "5", questionId: "q-4", pageNumber: 2 }),
      diagnostic({ kind: "vision_extra", number: "6", pageNumber: 2, y: 70 }),
      // 指向一道本地已经没有的题：退回按位置定位。
      diagnostic({ kind: "vision_extra", number: "7", questionId: "q-gone", pageNumber: 3, y: 5 }),
    ],
  });
}

let container: HTMLDivElement;
let root: Root;
let onRevealQuestion: ReturnType<typeof vi.fn>;
let onRevealPoint: ReturnType<typeof vi.fn>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  onRevealQuestion = vi.fn();
  onRevealPoint = vi.fn();
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

async function render(value: ReviewDocumentPayload) {
  await act(async () => {
    root.render(
      createElement(MissingCheckBar, {
        state: initReviewState(value),
        onRevealQuestion,
        onRevealPoint,
      }),
    );
  });
}

async function expand() {
  await act(async () => {
    container.querySelector<HTMLButtonElement>("[data-missing-check-toggle]")!.click();
  });
}

function items(kind?: string): HTMLButtonElement[] {
  const selector = kind ? `[data-check-item="${kind}"]` : "[data-check-item]";
  return Array.from(container.querySelectorAll<HTMLButtonElement>(selector));
}

describe("MissingCheckBar", () => {
  it("全部为零：一句「未发现问题」，没有可展开的按钮", async () => {
    await render(payload());
    expect(container.textContent).toBe("漏题检查：未发现问题");
    expect(container.querySelector("[data-missing-check-toggle]")).toBeNull();
  });

  it("一行计数：缺号 + 各类诊断，零项不显示", async () => {
    await render(busyPayload());
    const toggle = container.querySelector<HTMLButtonElement>("[data-missing-check-toggle]")!;
    expect(toggle.textContent).toBe("漏题检查：缺号 2 · 疑似吞题 1 · 疑似漏识别 1 · 视觉补报 3 · 无框页 1");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    await render(
      payload({
        diagnostics: [diagnostic({ kind: "vision_extra", questionId: "q-4" })],
      }),
    );
    expect(container.querySelector("[data-missing-check-toggle]")!.textContent).toBe("漏题检查：视觉补报 1");
  });

  it("点开是清单：缺号在前、诊断按类排好；文案按 kind 拼，text 只作证据行", async () => {
    await render(busyPayload());
    expect(container.querySelector("[data-missing-check-list]")).toBeNull();
    await expand();
    expect(container.querySelector("[data-missing-check-toggle]")!.getAttribute("aria-expanded")).toBe("true");

    expect(items().map((item) => item.dataset.checkItem)).toEqual([
      "gap",
      "gap",
      "swallowed_question",
      "unrecognized_anchor",
      "vision_extra",
      "vision_extra",
      "vision_extra",
      "page_without_boxes",
    ]);
    const [gap] = items("gap");
    expect(gap!.textContent).toContain("一、选择题 · 缺第 3 题");
    const swallowed = items("swallowed_question")[0]!;
    expect(swallowed.textContent).toContain("一、选择题 · 第 2 题疑似吞进了下一题");
    expect(swallowed.querySelector(".missing-check-evidence")!.textContent).toBe("【答案】C  3. 下列函数中……");
    expect(swallowed.textContent).toContain("第 1 页");
    expect(items("unrecognized_anchor")[0]!.textContent).toContain("以「3.」开头的一行没有被识别成题目");
    expect(items("page_without_boxes")[0]!.textContent).toContain("这一页没有任何题框");
  });

  it("带 questionId 的诊断：选中并定位那道题", async () => {
    await render(busyPayload());
    await expand();
    await act(async () => {
      items("swallowed_question")[0]!.click();
    });
    expect(onRevealQuestion).toHaveBeenCalledWith("q-2");
    expect(onRevealPoint).not.toHaveBeenCalled();
    expect(items("swallowed_question")[0]!.classList.contains("active")).toBe(true);
  });

  it("不带 questionId（或那道题本地已经没有了）的诊断：跳到 pageNumber + y；y 为 null 传 null（页首）", async () => {
    await render(busyPayload());
    await expand();
    await act(async () => {
      items("unrecognized_anchor")[0]!.click();
    });
    expect(onRevealPoint).toHaveBeenLastCalledWith(2, 12.5);

    await act(async () => {
      items("vision_extra")[2]!.click(); // questionId 指向 q-gone
    });
    expect(onRevealPoint).toHaveBeenLastCalledWith(3, 5);

    await act(async () => {
      items("page_without_boxes")[0]!.click();
    });
    expect(onRevealPoint).toHaveBeenLastCalledWith(3, null);
    expect(onRevealQuestion).not.toHaveBeenCalled();
  });

  it("缺号：选中本节「最近一题」（小于缺号的最大者）；本节没题 → 跳到本节起始页页首", async () => {
    await render(busyPayload());
    await expand();
    const [s1Gap, s2Gap] = items("gap");
    await act(async () => {
      s1Gap!.click(); // s-1 缺 3：q-2(2) 是小于 3 的最大者
    });
    expect(onRevealQuestion).toHaveBeenCalledWith("q-2");
    await act(async () => {
      s2Gap!.click(); // s-2 没有题，pageFrom = 3
    });
    expect(onRevealPoint).toHaveBeenCalledWith(3, null);
  });
});

// ---------------------------------------------------------------------------
// docs/rebuild/10e §四.2：「待绑定图片 N」
// ---------------------------------------------------------------------------

type WireLooseImage = components["schemas"]["LooseImageOut"];

function looseImage(overrides: Partial<WireLooseImage> & Pick<WireLooseImage, "id">): WireLooseImage {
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

/** 两张 pending（第 2 页那张的诊断排在前面）、一张本地已忽略但服务端诊断还没刷新的。 */
function loosePayload(): ReviewDocumentPayload {
  return payload({
    looseImages: [
      looseImage({ id: "li-1", pageNumber: 2, bbox: { x: 10, y: 30, width: 40, height: 8 } }),
      looseImage({ id: "li-2", pageNumber: 1, bbox: { x: 10, y: 80, width: 40, height: 8 } }),
      looseImage({ id: "li-3", pageNumber: 3, status: "ignored" }),
    ],
    diagnostics: [
      diagnostic({ kind: "pending_image", pageNumber: 2, y: 30, looseImageId: "li-1" }),
      diagnostic({ kind: "pending_image", pageNumber: 1, y: 80, looseImageId: "li-2" }),
      diagnostic({ kind: "pending_image", pageNumber: 3, y: 50, looseImageId: "li-3" }),
    ],
  });
}

let onRevealLooseImage: ReturnType<typeof vi.fn>;

async function renderState(state: ReturnType<typeof initReviewState>) {
  onRevealLooseImage = vi.fn();
  await act(async () => {
    root.render(createElement(MissingCheckBar, { state, onRevealQuestion, onRevealPoint, onRevealLooseImage }));
  });
}

describe("MissingCheckBar · 10e 待绑定图片", () => {
  it("计数条多一项「待绑定图片 N」（排最后）；本地已经处理过的不算", async () => {
    await renderState(initReviewState(loosePayload()));
    expect(container.querySelector("[data-missing-check-toggle]")!.textContent).toBe("漏题检查：待绑定图片 2");
    expect(container.querySelector('[data-check-kind="pending_image"]')).not.toBeNull();
  });

  it("清单按页码 × 自上而下；点一条定位到那张图并打开它的绑定面板", async () => {
    await renderState(initReviewState(loosePayload()));
    await expand();
    const rows = items("pending_image");
    expect(rows.map((row) => row.querySelector("small")?.textContent)).toEqual(["第 1 页", "第 2 页"]);
    expect(rows[0]!.textContent).toContain("待绑定图片");
    await act(async () => {
      rows[1]!.click();
    });
    expect(onRevealLooseImage).toHaveBeenCalledWith("li-1");
    expect(onRevealPoint).not.toHaveBeenCalled();
  });

  it("绑定 / 忽略的回执一到就减一；撤销回到待绑定的图即使诊断里还没有也补进来", async () => {
    const state = initReviewState(loosePayload());
    const bound = reviewReducer(state, {
      type: "APPLY_SERVER_LOOSE_IMAGE",
      looseImage: looseImage({ id: "li-2", pageNumber: 1, status: "bound", boundQuestionId: "q-2", boundAssetId: "a-1" }),
    });
    await renderState(bound);
    expect(container.querySelector("[data-missing-check-toggle]")!.textContent).toBe("漏题检查：待绑定图片 1");

    const reopened = reviewReducer(state, {
      type: "APPLY_SERVER_LOOSE_IMAGE",
      looseImage: looseImage({ id: "li-3", pageNumber: 3, status: "pending" }),
    });
    await renderState(reopened);
    expect(container.querySelector("[data-missing-check-toggle]")!.textContent).toBe("漏题检查：待绑定图片 3");
  });

  it("诊断指向一张本地没有的图：退回按位置定位", async () => {
    await renderState(
      initReviewState(
        payload({ diagnostics: [diagnostic({ kind: "pending_image", pageNumber: 2, y: 64, looseImageId: "li-x" })] }),
      ),
    );
    await expand();
    await act(async () => {
      items("pending_image")[0]!.click();
    });
    expect(onRevealLooseImage).not.toHaveBeenCalled();
    expect(onRevealPoint).toHaveBeenCalledWith(2, 64);
  });
});

describe("MissingCheckBar · 10f §六 入库后合并", () => {
  const TARGET = {
    questionId: "q-old",
    source: {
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
    },
    hasAnswer: true,
    displayAfterMerge: "existing" as const,
  };

  /** 第 4 题、第 2 题入库后会合并（故意倒着放：清单与定位按卷面顺序走）。 */
  function withMergeTargets(base: ReviewDocumentPayload = payload()): ReviewDocumentPayload {
    const questions = base.sections[0]!.questions;
    questions[2]!.mergeTarget = TARGET;
    questions[1]!.mergeTarget = TARGET;
    return base;
  }

  it("只有合并提示、没有问题：计数行先写「未发现问题」，再写「入库后合并 N 题」；不按问题的样子呈现", async () => {
    await render(withMergeTargets());
    const bar = container.querySelector<HTMLElement>(".missing-check-bar")!;
    expect(bar.dataset.missingCheck).toBe("info");
    expect(bar.classList.contains("info-only")).toBe(true);
    expect(container.querySelector("[data-missing-check-toggle]")!.textContent).toBe(
      "漏题检查：未发现问题 · 入库后合并 2 题",
    );
  });

  it("清单里只有一条提示；点它定位到卷面顺序的第一道", async () => {
    await render(withMergeTargets());
    await expand();
    expect(items()).toHaveLength(1);
    const [item] = items("merge");
    expect(item!.querySelector(".missing-check-kind")!.textContent).toBe("提示");
    expect(item!.querySelector("strong")!.textContent).toBe("入库后合并 2 题");
    expect(item!.querySelector(".missing-check-note")!.textContent).toBe(
      "第 2、4 题与题库里已有的同一道题相同，入库后合并显示；不影响入库",
    );
    await act(async () => {
      item!.click();
    });
    expect(onRevealQuestion).toHaveBeenCalledWith("q-2");
    expect(onRevealPoint).not.toHaveBeenCalled();
  });

  it("与问题并存：排在计数行与清单的最后，整行照旧是问题的样子", async () => {
    await render(withMergeTargets(busyPayload()));
    const bar = container.querySelector<HTMLElement>(".missing-check-bar")!;
    expect(bar.dataset.missingCheck).toBe("issues");
    expect(bar.classList.contains("info-only")).toBe(false);
    expect(container.querySelector("[data-missing-check-toggle]")!.textContent).toBe(
      "漏题检查：缺号 2 · 疑似吞题 1 · 疑似漏识别 1 · 视觉补报 3 · 无框页 1 · 入库后合并 2 题",
    );
    await expand();
    expect(items().at(-1)!.dataset.checkItem).toBe("merge");
    expect(items("merge")).toHaveLength(1);
  });

  it("标过「不是同一道题」、已在组里的题都不算", async () => {
    const value = payload();
    value.sections[0]!.questions[0]!.mergeOptOut = true;
    value.sections[0]!.questions[1]!.merge = {
      groupId: "g-1",
      mainQuestionId: "q-old",
      isMain: false,
      pinned: false,
      answersDisagree: false,
    };
    await render(value);
    expect(container.textContent).toBe("漏题检查：未发现问题");
    expect(container.querySelector("[data-missing-check-toggle]")).toBeNull();
  });
});
