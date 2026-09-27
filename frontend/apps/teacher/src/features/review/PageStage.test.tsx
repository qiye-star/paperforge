// @vitest-environment happy-dom
/**
 * `PageStage` / `BoxOverlay` 的渲染与交互契约（docs/plan/10 §3.1/§3.3、docs/rebuild/10 §2.3）。
 *
 * 断言的是"渲染出来的 DOM 能观察到的东西"，不看内部结构：
 *
 * 1. 每一页的题框 / 资产框按**百分比**摆到正确位置（`left/top/width/height`），当前页的
 *    可编辑框是 `.region-edit-box`。
 * 2. 同页资产叠层来自 T14 选择器 `assetsForPage`——**跨题目**收集，不只是当前选中那道题的资产。
 * 3. 在可编辑框上 `pointerdown` 会请求指针捕获，随后在页面元素上的 `pointermove` 会经 rAF 合并
 *    落到 `.region-edit-box` 的新位置（拖拽链路端到端）。
 * 4. 点击翻页按钮会调用 `showPage`（表现为 `scrollTo` 被调用 + 当前页切换），命令式句柄 `showPage`
 *    亦然。点击另一页的题框**只选中、不滚动**（10d §二.2：框就在教师眼前）。
 * 5. docs/rebuild/10d §二.1/§二.2：每页画出所有题的框（状态色 / auto_vision 虚线 / 跨节同号标签）与
 *    只读答案区细线；`revealQuestion` 把首段框顶滚到视口 20% 处（缩放 55/82/120 下都对）并播 1.2 秒
 *    高亮，没有框的题退回 `showPage`；`revealPoint` 定位到某页某高度。
 *
 * rAF/scorllTo/setPointerCapture 都用手动 stub：happy-dom 没有布局，也没有指针捕获。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, useReducer, useRef, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";

import type { components } from "@jianti/api-client";

import { PageStage, type PageStageHandle } from "./PageStage";
import {
  initReviewState,
  reviewReducer,
  type ReviewAction,
  type ReviewDocumentPayload,
  type ReviewState,
} from "./reviewMachine";
import { REVEAL_PULSE_MS } from "./stageScroll";

type BBox = components["schemas"]["BBox"];
type WireAsset = components["schemas"]["QuestionAssetOut"];

const DOC_ID = "doc-1";
const REGION_1: BBox = { x: 8, y: 8, width: 84, height: 36 };
const REGION_2: BBox = { x: 10, y: 12, width: 70, height: 30 };

function asset(over: Partial<WireAsset> & { id: string; bbox: BBox; pageId: string }): WireAsset {
  return {
    createdAt: "2026-01-01T00:00:00Z",
    cropKey: null,
    imageUrl: null,
    kind: "figure",
    label: "",
    nativeHeight: null,
    nativeWidth: null,
    optionKey: null,
    position: 0,
    role: "question",
    source: "pdf_xobject",
    sourceKey: null,
    ...over,
  };
}

function payload(): ReviewDocumentPayload {
  return {
    document: {
      id: DOC_ID,
      name: "2020年数学.pdf",
      mimeType: "application/pdf",
      pageCount: 2,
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
    pages: [
      { id: "p-1", pageNumber: 1, width: 700, height: 1000, imageUrl: "https://minio.local/p1.jpg", status: "ready" },
      { id: "p-2", pageNumber: 2, width: 700, height: 1000, imageUrl: "https://minio.local/p2.jpg", status: "ready" },
    ],
    sections: [
      {
        id: "s-1",
        label: "一、选择题",
        subject: "数学",
        ordinal: 0,
        isQuestionSection: true,
        subjectNeedsReview: false,
        pageFrom: 1,
        pageTo: 2,
        missingNumbers: [],
        questions: [
          {
            id: "q-1",
            documentId: DOC_ID,
            sectionId: "s-1",
            folderId: null,
            visibility: "private",
            number: "1",
            type: "single",
            stem: "题干一",
            options: null,
            answer: "A",
            answerSource: null,
            answerStatus: "present",
            analysis: "",
            score: 5,
            pageNumber: 1,
            bbox: REGION_1,
            regions: [
              { id: "r-1", pageId: "p-1", pageNumber: 1, position: 0, bbox: REGION_1, source: "manual", part: "question" },
            ],
            // 资产跨页：a-2 属于 q-2，但落在第 1 页——叠层应把**两道题**的资产都画出来。
            assets: [
              asset({ id: "a-1", pageId: "p-1", bbox: { x: 20, y: 25, width: 15, height: 10 } }),
              asset({
                id: "a-2",
                pageId: "p-1",
                role: "answer",
                bbox: { x: 50, y: 55, width: 12, height: 12 },
              }),
            ],
            tags: [],
            status: "pending",
            needsHumanReview: false,
            confidence: 0.9,
            agreement: "both_agree",
            fieldDiff: [],
            sources: [],
            mergeOptOut: false,
          },
          {
            id: "q-2",
            documentId: DOC_ID,
            sectionId: "s-1",
            folderId: null,
            visibility: "private",
            number: "2",
            type: "single",
            stem: "题干二",
            options: null,
            answer: "B",
            answerSource: null,
            answerStatus: "present",
            analysis: "",
            score: 5,
            pageNumber: 2,
            bbox: REGION_2,
            regions: [
              { id: "r-2", pageId: "p-2", pageNumber: 2, position: 0, bbox: REGION_2, source: "manual", part: "question" },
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
          },
        ],
      },
    ],
    reviewReady: true,
    integrityFailure: null,
    sectionWarnings: [],
    stats: {
      autoIngestCount: 0,
      conflictCount: 0,
      pendingCount: 2,
      questionCount: 2,
      textOnlyCount: 0,
      visionOnlyCount: 0,
      visionSingleCount: 0,
    },
  };
}

let container: HTMLDivElement;
let root: Root;
let latestState: ReviewState;
let latestDispatch: (action: ReviewAction) => void;
let latestHandle: RefObject<PageStageHandle | null>;
/** 每条用例可以换一份载荷（缺省是上面的两页两题）。 */
let payloadFactory: () => ReviewDocumentPayload = payload;
let frameCallbacks: Array<() => void>;
let scrollTo: ReturnType<typeof vi.fn>;
let setPointerCapture: ReturnType<typeof vi.fn>;

function flushFrames() {
  const current = frameCallbacks;
  frameCallbacks = [];
  for (const callback of current) callback();
}

function Harness() {
  const [state, dispatch] = useReducer(reviewReducer, payloadFactory(), initReviewState);
  const stageRef = useRef<PageStageHandle>(null);
  latestState = state;
  latestDispatch = dispatch;
  latestHandle = stageRef;
  return createElement(PageStage, { state, dispatch, ref: stageRef });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  payloadFactory = payload;
  frameCallbacks = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frameCallbacks.push(() => callback(0));
    return frameCallbacks.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});

  scrollTo = vi.fn();
  setPointerCapture = vi.fn();
  Object.defineProperty(Element.prototype, "scrollTo", {
    configurable: true,
    writable: true,
    value: scrollTo,
  });
  Object.defineProperty(Element.prototype, "setPointerCapture", {
    configurable: true,
    writable: true,
    value: setPointerCapture,
  });

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function render() {
  await act(async () => {
    root.render(createElement(Harness));
  });
}

function pointerEvent(type: string, init: { clientX?: number; clientY?: number } = {}) {
  const Ctor: typeof MouseEvent =
    typeof PointerEvent === "function" ? (PointerEvent as unknown as typeof MouseEvent) : MouseEvent;
  return new Ctor(type, { bubbles: true, cancelable: true, ...init });
}

/** 页面元素在 happy-dom 里没有布局——手工给一个 rect（宽 800 ≈ 等价的 zoom 基准）。 */
function stubPageRect() {
  for (const element of container.querySelectorAll(".exam-page")) {
    element.getBoundingClientRect = () =>
      ({ width: 800, height: 1000, top: 0, left: 0, bottom: 1000, right: 800, x: 0, y: 0 }) as DOMRect;
  }
}

describe("PageStage / BoxOverlay", () => {
  it("每页按给定 zoom 渲染，题框与资产框落在正确的百分比位置", async () => {
    await render();

    const pages = container.querySelectorAll(".exam-page");
    expect(pages).toHaveLength(2);
    // zoom 默认 82（reviewMachine 的 DEFAULT_ZOOM）。
    expect((pages[0] as HTMLElement).style.width).toBe("82%");
    expect((pages[1] as HTMLElement).style.width).toBe("82%");

    const questionBoxes = container.querySelectorAll(".question-box");
    expect(questionBoxes).toHaveLength(2);
    const q1 = questionBoxes[0] as HTMLElement;
    expect(q1.style.left).toBe("8%");
    expect(q1.style.top).toBe("8%");
    expect(q1.style.width).toBe("84%");
    expect(q1.style.height).toBe("36%");
    expect(q1.classList.contains("active")).toBe(true); // 第一道题默认选中
    const q2 = questionBoxes[1] as HTMLElement;
    expect(q2.style.left).toBe("10%");

    // 资产叠层收集**两道题**在第 1 页的资产（a-2 属于 q-2）。
    const passiveAssets = container.querySelectorAll(".asset-box-passive");
    expect(passiveAssets).toHaveLength(2);
    const a1 = passiveAssets[0] as HTMLElement;
    expect(a1.style.left).toBe("20%");
    expect(a1.style.top).toBe("25%");
    expect(a1.classList.contains("role-question")).toBe(true);
    const a2 = passiveAssets[1] as HTMLElement;
    expect(a2.style.left).toBe("50%");
    expect(a2.classList.contains("role-answer")).toBe(true);

    // 当前页（第 1 页）上有可编辑题框，位置与 region 一致。
    const editable = container.querySelectorAll(".region-edit-box");
    expect(editable).toHaveLength(1);
    expect((editable[0] as HTMLElement).style.left).toBe("8%");
    expect((editable[0] as HTMLElement).style.height).toBe("36%");
  });

  it("在可编辑框上 pointerdown 请求指针捕获，随后 pointermove 经 rAF 落到新位置", async () => {
    await render();
    stubPageRect();

    const handle = container.querySelector(".region-edit-box .resize-handle")!;
    await act(async () => {
      handle.dispatchEvent(pointerEvent("pointerdown", { clientX: 100, clientY: 100 }));
    });
    expect(setPointerCapture).toHaveBeenCalled(); // 指针捕获在页面元素上

    // 拖右下角缩放把手：+40px / 800 = +5%，region 宽 84 → 允许（上限 100-8=92）。
    const page = container.querySelector(".exam-page")!;
    await act(async () => {
      page.dispatchEvent(pointerEvent("pointermove", { clientX: 140, clientY: 100 }));
    });
    // 帧还没有推：DOM 未变。
    expect((container.querySelector(".region-edit-box") as HTMLElement).style.width).toBe("84%");
    await act(async () => {
      flushFrames();
    });
    expect((container.querySelector(".region-edit-box") as HTMLElement).style.width).toBe("89%");

    await act(async () => {
      page.dispatchEvent(pointerEvent("pointerup"));
    });
  });

  it("点击另一页的题框：只选中该题并切当前页，不滚动舞台（10d §二.2）", async () => {
    await render();
    stubPageRect();

    const q2 = container.querySelectorAll(".question-box")[1] as HTMLElement;
    await act(async () => {
      q2.click();
    });
    await act(async () => {
      flushFrames();
    });

    expect(latestState.currentPage).toBe(2);
    expect(latestState.selectedQuestionId).toBe("q-2");
    // 框就在教师眼前——滚到页首反而把它挪走（旧行为），现在不滚。
    expect(scrollTo).not.toHaveBeenCalled();
    // 可编辑框跟着移到第 2 页的 region。
    const editable = container.querySelector(".region-edit-box") as HTMLElement;
    expect(editable.style.left).toBe("10%");
    expect(q2.classList.contains("active")).toBe(true);
  });

  it("点击翻页按钮（页面指示器）调用 showPage，命令式句柄亦然", async () => {
    await render();
    stubPageRect();

    const next = container.querySelector(
      '.page-switch button[aria-label="下一页"]',
    ) as HTMLButtonElement;
    await act(async () => {
      next.click();
    });
    await act(async () => {
      flushFrames();
    });
    expect(latestState.currentPage).toBe(2);
    expect(scrollTo).toHaveBeenCalledTimes(1);

    // 命令式句柄：直接跳回第 1 页。
    await act(async () => {
      latestHandle.current?.showPage(1);
    });
    await act(async () => {
      flushFrames();
    });
    expect(latestState.currentPage).toBe(1);
    expect(scrollTo).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// docs/rebuild/10d §二.1 / §二.2
// ---------------------------------------------------------------------------

type WireQuestion = ReviewDocumentPayload["sections"][number]["questions"][number];

/**
 * 两节四题：
 * - 第 1 页：q-1（一、选择题 第 1 题，两路一致 → 绿，auto_text，带一块答案区）、
 *            q-3（二、填空题 第 1 题——跨节同号，冲突 → 橙，auto_vision 虚线）
 * - 第 2 页：q-2（第 2 题，仅视觉 → 灰，manual）
 * - q-4：没有任何框（视觉补报），用来测 revealQuestion 的退回路径。
 */
function payload10d(): ReviewDocumentPayload {
  const base = payload();
  const section = base.sections[0]!;
  const [q1, q2] = section.questions as [WireQuestion, WireQuestion];
  q1.regions = [{ ...q1.regions![0]!, source: "auto_text" }];
  q1.answerRegions = [{ pageNumber: 1, bbox: { x: 8, y: 46, width: 84, height: 10 }, source: "auto_text" }];
  q2.agreement = "vision_only";
  const q3: WireQuestion = {
    ...q2,
    id: "q-3",
    sectionId: "s-2",
    number: "1",
    pageNumber: 1,
    agreement: "conflict",
    regions: [
      {
        id: "r-3",
        pageId: "p-1",
        pageNumber: 1,
        position: 0,
        bbox: { x: 8, y: 60, width: 84, height: 20 },
        source: "auto_vision",
        part: "question",
      },
    ],
    answerRegions: [],
  };
  const q4: WireQuestion = { ...q2, id: "q-4", sectionId: "s-2", number: "5", regions: [], answerRegions: [] };
  base.sections.push({
    ...section,
    id: "s-2",
    label: "二、填空题",
    ordinal: 1,
    questions: [q3, q4],
  });
  return base;
}

const STAGE_HEIGHT = 900;
const STAGE_PADDING_TOP = 20;
const WRAP_PADDING_TOP = 20;
const WRAP_GAP = 30;

/**
 * 按某个缩放给 happy-dom 补上布局：页面宽 = zoom% × 800，高按 700×1000 的比例；包裹层自上而下排，
 * 间距与 globals.css 一致（舞台上内边距 20、包裹层上内边距 20、包裹层间距 30）。返回每页的
 * `{wrapperTop, pageHeight}`，用例按规格公式独立算期望值。
 */
function stubStageLayout(zoom: number): Map<number, { wrapperTop: number; pageHeight: number }> {
  const stage = container.querySelector(".page-stage-continuous") as HTMLElement;
  Object.defineProperty(stage, "clientHeight", { configurable: true, get: () => STAGE_HEIGHT });
  const layout = new Map<number, { wrapperTop: number; pageHeight: number }>();
  let cursor = STAGE_PADDING_TOP;
  container.querySelectorAll<HTMLElement>(".exam-page-wrap").forEach((wrapper, index) => {
    const page = wrapper.querySelector(".exam-page") as HTMLElement;
    const pageHeight = ((zoom / 100) * 800 * 1000) / 700;
    const wrapperTop = cursor;
    Object.defineProperty(wrapper, "offsetTop", { configurable: true, get: () => wrapperTop });
    Object.defineProperty(page, "offsetTop", { configurable: true, get: () => WRAP_PADDING_TOP });
    Object.defineProperty(page, "offsetHeight", { configurable: true, get: () => pageHeight });
    layout.set(index + 1, { wrapperTop, pageHeight });
    cursor += WRAP_PADDING_TOP + pageHeight + WRAP_GAP;
  });
  return layout;
}

function lastScrollTop(): number | undefined {
  const call = scrollTo.mock.calls.at(-1) as [ScrollToOptions] | undefined;
  return call?.[0].top;
}

describe("10d：全题框线", () => {
  it("每页画出该页所有题的框：状态色、auto_vision 虚线、跨节同号的节简称标签", async () => {
    payloadFactory = payload10d;
    await render();

    const [page1, page2] = Array.from(container.querySelectorAll<HTMLElement>(".exam-page"));
    const boxes1 = Array.from(page1!.querySelectorAll<HTMLElement>(".question-box"));
    const boxes2 = Array.from(page2!.querySelectorAll<HTMLElement>(".question-box"));
    expect(boxes1.map((box) => box.dataset.questionId)).toEqual(["q-1", "q-3"]);
    expect(boxes2.map((box) => box.dataset.questionId)).toEqual(["q-2"]);
    // q-4 没有框：哪一页都不画。
    expect(container.querySelector('.question-box[data-question-id="q-4"]')).toBeNull();

    const [q1Box, q3Box] = boxes1 as [HTMLElement, HTMLElement];
    const q2Box = boxes2[0]!;
    expect(q1Box.classList.contains("status-done")).toBe(true);
    expect(q3Box.classList.contains("status-conflict")).toBe(true);
    expect(q2Box.classList.contains("status-pending")).toBe(true);
    // 来源：只有 auto_vision 画虚线。
    expect(q3Box.classList.contains("source-auto-vision")).toBe(true);
    expect(q1Box.classList.contains("source-auto-vision")).toBe(false);
    expect(q3Box.dataset.regionSource).toBe("auto_vision");
    // 跨节同号（两节都有第 1 题）→ 题号前多一枚节简称小块（简名：选择 / 填空）；第 2 题全卷唯一 → 只写题号。
    expect(q1Box.querySelector(".question-box-section")!.textContent).toBe("选择");
    expect(q1Box.querySelector(".question-box-label")!.textContent).toBe("选择1");
    expect(q3Box.querySelector(".question-box-section")!.textContent).toBe("填空");
    expect(q3Box.querySelector(".question-box-section")!.getAttribute("title")).toBe("二、填空题");
    expect(q2Box.querySelector(".question-box-section")).toBeNull();
    expect(q2Box.querySelector(".question-box-label")!.textContent).toBe("2");
    expect(q3Box.getAttribute("aria-label")).toBe("二、填空题 第 1 题范围");
    // 选中题（第一题）加粗。
    expect(q1Box.classList.contains("active")).toBe(true);
    expect(q3Box.classList.contains("active")).toBe(false);
  });

  it("没选中的题的答案区只画一圈浅色细线（不可交互），标「第 N 题 · 答案区」；选中题在当前页的那块是可拖的编辑框", async () => {
    payloadFactory = payload10d;
    await render();

    // 选中的就是 q-1、当前页第 1 页：它的答案区是编辑框，不再另画一份静态细线。
    expect(container.querySelector('.answer-region-box[data-answer-region-for="q-1"]')).toBeNull();
    const editBox = container.querySelector<HTMLElement>('.answer-edit-box[data-answer-edit-for="q-1"]')!;
    expect(editBox.style.top).toBe("46%");
    // 跨节同号（两节都有第 1 题）：标签前带节简称。
    expect(editBox.textContent).toContain("选择 第 1 题 · 答案区");
    expect(editBox.querySelector('button[aria-label="缩放答案区"]')).not.toBeNull();

    // 选中别的题之后，q-1 的答案区回到静态细线：不是按钮、读屏跳过，标签照样在（看得出它是哪道题的）。
    await act(async () => {
      latestDispatch({ type: "SELECT_QUESTION", questionId: "q-3" });
    });
    expect(container.querySelector(".answer-edit-box")).toBeNull();
    const answers = container.querySelectorAll<HTMLElement>(".answer-region-box");
    expect(answers).toHaveLength(1);
    const answer = answers[0]!;
    expect(answer.tagName).toBe("SPAN"); // 不是按钮：点不到、拿不到焦点
    expect(answer.getAttribute("aria-hidden")).toBe("true");
    expect(answer.dataset.answerRegionFor).toBe("q-1");
    expect(answer.style.top).toBe("46%");
    expect(answer.classList.contains("active")).toBe(false);
    expect(answer.textContent).toBe("选择 第 1 题 · 答案区");
  });

  it("拖过的 auto_vision 框翻成 manual，虚线随之变回实线", async () => {
    payloadFactory = payload10d;
    await render();
    await act(async () => {
      latestDispatch({ type: "SELECT_QUESTION", questionId: "q-3", pageNumber: 1 });
    });
    stubPageRect();
    await act(async () => {
      container
        .querySelector(".region-edit-box")!
        .dispatchEvent(pointerEvent("pointerdown", { clientX: 100, clientY: 100 }));
    });
    await act(async () => {
      container.querySelector(".exam-page")!.dispatchEvent(pointerEvent("pointermove", { clientX: 120, clientY: 100 }));
    });
    await act(async () => {
      flushFrames();
    });
    const q3Box = container.querySelector<HTMLElement>('.question-box[data-question-id="q-3"]')!;
    expect(q3Box.classList.contains("source-auto-vision")).toBe(false);
    expect(q3Box.dataset.regionSource).toBe("manual");
  });
});

describe("10d：revealQuestion / revealPoint", () => {
  it.each([55, 82, 120])("缩放 %i：首段框顶落在舞台视口 20% 处（与缩放无关的百分比换算）", async (zoom) => {
    payloadFactory = payload10d;
    await render();
    await act(async () => {
      latestDispatch({ type: "SET_ZOOM", zoom });
    });
    const layout = stubStageLayout(zoom);

    // q-2 在第 2 页，bbox.y = 12%。
    await act(async () => {
      latestHandle.current?.revealQuestion("q-2");
    });
    await act(async () => {
      flushFrames();
    });

    const page2 = layout.get(2)!;
    const expected = Math.round(
      page2.wrapperTop + WRAP_PADDING_TOP + 0.12 * page2.pageHeight - 0.2 * STAGE_HEIGHT,
    );
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(lastScrollTop()).toBe(expected);
    expect((scrollTo.mock.calls[0] as [ScrollToOptions])[0].behavior).toBe("smooth");
    expect(latestState.currentPage).toBe(2);
    // 页面宽度确实跟着缩放变了（公式里唯一随缩放变化的输入是页面实际高度）。
    expect((container.querySelector(".exam-page") as HTMLElement).style.width).toBe(`${zoom}%`);
  });

  it("框靠近页顶时 scrollTop 钳到 0", async () => {
    payloadFactory = payload10d;
    await render();
    stubStageLayout(82);
    await act(async () => {
      latestHandle.current?.revealQuestion("q-1"); // 第 1 页 y = 8%
    });
    await act(async () => {
      flushFrames();
    });
    expect(lastScrollTop()).toBe(0);
  });

  it("没有框的题退回 showPage：滚到所在页的页首", async () => {
    payloadFactory = payload10d;
    await render();
    const layout = stubStageLayout(82);
    await act(async () => {
      latestHandle.current?.revealQuestion("q-4"); // 第 2 页，无 region
    });
    await act(async () => {
      flushFrames();
    });
    expect(lastScrollTop()).toBe(layout.get(2)!.wrapperTop - 8);
    expect(container.querySelector("[data-reveal-pulse]")).toBeNull();
  });

  it("定位后在那个框上播 1.2 秒高亮，之后收起；再次定位会重新挂一个新的高亮元素", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      payloadFactory = payload10d;
      await render();
      stubStageLayout(82);
      await act(async () => {
        latestHandle.current?.revealQuestion("q-3");
      });
      const pulse = container.querySelector<HTMLElement>("[data-reveal-pulse]");
      expect(pulse).not.toBeNull();
      expect(pulse!.classList.contains("question-box-pulse")).toBe(true);
      // 叠在 q-3 的框上（第 1 页 y = 60%）。
      expect(pulse!.style.top).toBe("60%");
      expect(pulse!.closest(".exam-page")).toBe(container.querySelector(".exam-page"));

      await act(async () => {
        vi.advanceTimersByTime(REVEAL_PULSE_MS - 100);
      });
      expect(container.querySelector("[data-reveal-pulse]")).toBe(pulse);

      // 1.2 秒内再定位一次：换一个新元素（CSS 动画从头播），计时重新开始。
      await act(async () => {
        latestHandle.current?.revealQuestion("q-3");
      });
      const second = container.querySelector("[data-reveal-pulse]");
      expect(second).not.toBeNull();
      expect(second).not.toBe(pulse);

      await act(async () => {
        vi.advanceTimersByTime(REVEAL_PULSE_MS);
      });
      expect(container.querySelector("[data-reveal-pulse]")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("revealPoint：把某页第 y% 行放到 20% 处并画横线；y 为 null 时退回页首", async () => {
    payloadFactory = payload10d;
    await render();
    const layout = stubStageLayout(82);

    await act(async () => {
      latestHandle.current?.revealPoint(2, 50);
    });
    await act(async () => {
      flushFrames();
    });
    const page2 = layout.get(2)!;
    expect(lastScrollTop()).toBe(
      Math.round(page2.wrapperTop + WRAP_PADDING_TOP + 0.5 * page2.pageHeight - 0.2 * STAGE_HEIGHT),
    );
    expect(latestState.currentPage).toBe(2);
    const marker = container.querySelectorAll(".exam-page")[1]!.querySelector<HTMLElement>("[data-reveal-point]");
    expect(marker?.style.top).toBe("50%");

    await act(async () => {
      latestHandle.current?.revealPoint(1, null);
    });
    await act(async () => {
      flushFrames();
    });
    expect(lastScrollTop()).toBe(layout.get(1)!.wrapperTop - 8);
  });
});

describe("10d §三：共用材料的蓝框", () => {
  function materialPayload(): ReviewDocumentPayload {
    const base = payload10d();
    base.sections[1]!.materials = [
      {
        id: "m-1",
        sectionId: "s-2",
        ordinal: 0,
        content: "阅读材料",
        pageNumber: 2,
        regions: [
          { pageNumber: 2, bbox: { x: 8, y: 40, width: 84, height: 20 } },
          { pageNumber: 1, bbox: { x: 8, y: 84, width: 84, height: 12 } },
        ],
        origin: "between",
        questionIds: ["q-3", "q-4"],
      },
    ];
    return base;
  }

  it("每页画出材料在该页的框（蓝框、标「材料」），点击只选中材料、不滚动", async () => {
    payloadFactory = materialPayload;
    await render();
    const [page1, page2] = Array.from(container.querySelectorAll<HTMLElement>(".exam-page"));
    const box1 = page1!.querySelector<HTMLElement>('.material-box[data-material-id="m-1"]')!;
    const box2 = page2!.querySelector<HTMLElement>('.material-box[data-material-id="m-1"]')!;
    expect(box1.style.top).toBe("84%");
    expect(box2.style.top).toBe("40%");
    expect(box2.querySelector(".material-box-label")!.textContent).toBe("材料 · 2 题");

    await act(async () => {
      box2.click();
    });
    await act(async () => {
      flushFrames();
    });
    expect(latestState.selectedMaterialId).toBe("m-1");
    expect(latestState.currentPage).toBe(2);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(box2.classList.contains("active")).toBe(true);
    // 选中材料时题目那一侧没有「当前编辑对象」：不画可拖动题框，题框也不加粗。
    expect(container.querySelector(".region-edit-box")).toBeNull();
    expect(container.querySelector(".question-box.active")).toBeNull();
  });

  it("revealMaterial：首段框（按页排序后的第一段）顶落在视口 20% 处并高亮；没有框的材料退回页首", async () => {
    payloadFactory = materialPayload;
    await render();
    const layout = stubStageLayout(82);
    await act(async () => {
      latestHandle.current?.revealMaterial("m-1");
    });
    await act(async () => {
      flushFrames();
    });
    const page1 = layout.get(1)!;
    expect(lastScrollTop()).toBe(Math.round(page1.wrapperTop + WRAP_PADDING_TOP + 0.84 * page1.pageHeight - 0.2 * STAGE_HEIGHT));
    const pulse = container.querySelector<HTMLElement>("[data-reveal-pulse]")!;
    expect(pulse.style.top).toBe("84%");

    payloadFactory = () => {
      const value = materialPayload();
      value.sections[1]!.materials![0]!.regions = [];
      return value;
    };
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await render();
    const bare = stubStageLayout(82);
    await act(async () => {
      latestHandle.current?.revealMaterial("m-1");
    });
    await act(async () => {
      flushFrames();
    });
    expect(lastScrollTop()).toBe(bare.get(2)!.wrapperTop - 8);
  });
});

// ---------------------------------------------------------------------------
// docs/rebuild/10e §四：待绑定图片的框、答案区可拖动、题框 → 答案区连线
// ---------------------------------------------------------------------------

/**
 * 在 10d 夹具上加：
 * - q-3（第 1 页、auto_vision）的答案区在**第 2 页**顶上 → 跨页连线 + 「↓ 第 2 页」；
 * - 第 1 页两张待绑定图片（`pending` / `ignored`），第 2 页一张已绑定的（不画）。
 */
function payload10e(): ReviewDocumentPayload {
  const base = payload10d();
  const q3 = base.sections[1]!.questions[0]!;
  q3.answerRegions = [{ pageNumber: 2, bbox: { x: 10, y: 5, width: 80, height: 5 }, source: "auto_text" }];
  base.looseImages = [
    {
      id: "li-p",
      pageNumber: 1,
      bbox: { x: 10, y: 82, width: 30, height: 8 },
      status: "pending",
      reason: "after_answer",
      candidates: [],
      boundQuestionId: null,
      boundMaterialId: null,
      boundAssetId: null,
    },
    {
      id: "li-i",
      pageNumber: 1,
      bbox: { x: 50, y: 88, width: 20, height: 5 },
      status: "ignored",
      reason: "section_leading",
      candidates: [],
      boundQuestionId: null,
      boundMaterialId: null,
      boundAssetId: null,
    },
    {
      id: "li-b",
      pageNumber: 2,
      bbox: { x: 50, y: 60, width: 20, height: 5 },
      status: "bound",
      reason: "after_answer",
      candidates: [],
      boundQuestionId: "q-2",
      boundMaterialId: null,
      boundAssetId: "a-9",
    },
  ];
  return base;
}

let stageProps: { showConnectors?: boolean } = {};

function Harness10e() {
  const [state, dispatch] = useReducer(reviewReducer, payloadFactory(), initReviewState);
  const stageRef = useRef<PageStageHandle>(null);
  latestState = state;
  latestDispatch = dispatch;
  latestHandle = stageRef;
  return createElement(PageStage, { state, dispatch, ref: stageRef, ...stageProps });
}

async function render10e(props: { showConnectors?: boolean } = {}) {
  stageProps = props;
  payloadFactory = payload10e;
  await act(async () => {
    root.render(createElement(Harness10e));
  });
}

function pages(): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(".exam-page"));
}

function linesOn(page: HTMLElement): SVGPolylineElement[] {
  // 只取题框 → 答案区那一类：同一层 SVG 里还有题图 → 题目连线（`polyline.image-connector`，10e §八.2.3）。
  return Array.from(page.querySelectorAll<SVGPolylineElement>("svg.answer-connectors polyline.answer-connector"));
}

describe("10e：题框 → 答案区连线", () => {
  it("每页一层 SVG：viewBox 0 0 100 100、preserveAspectRatio none、不接指针事件；每条线 non-scaling-stroke", async () => {
    await render10e();
    const [page1, page2] = pages() as [HTMLElement, HTMLElement];
    expect(page1.querySelectorAll("svg.answer-connectors")).toHaveLength(1);
    const svg = page1.querySelector("svg.answer-connectors")!;
    expect(svg.getAttribute("viewBox")).toBe("0 0 100 100");
    expect(svg.getAttribute("preserveAspectRatio")).toBe("none");
    expect(svg.getAttribute("pointer-events")).toBe("none");
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    // 第 1 页：q-1 同页一条 + q-3 连到页底一条；第 2 页：q-3 从页顶连进答案区一条（q-2 没有答案区）。
    expect(linesOn(page1).map((line) => line.dataset.connectorFor)).toEqual(["q-1", "q-3"]);
    expect(linesOn(page2).map((line) => line.dataset.connectorFor)).toEqual(["q-3"]);
    for (const line of [...linesOn(page1), ...linesOn(page2)]) {
      expect(line.getAttribute("vector-effect")).toBe("non-scaling-stroke");
    }
    // 同页：左侧括号形——题框左沿居中 (8, 26) → 竖轨 x=6.4 → 答案区左沿居中 (8, 51)。
    const q1Line = linesOn(page1)[0]!;
    expect(q1Line.getAttribute("points")).toBe("8,26 6.4,26 6.4,51 8,51");
  });

  it("选中题 1.5px 不透明、其余 1px 35%；颜色类随题框状态；auto_vision 虚线", async () => {
    await render10e();
    const [q1Line, q3Line] = linesOn(pages()[0]!) as [SVGPolylineElement, SVGPolylineElement];
    expect(q1Line.getAttribute("stroke-width")).toBe("1.5");
    expect(q1Line.getAttribute("stroke-opacity")).toBe("1");
    expect(q1Line.classList.contains("active")).toBe(true);
    expect(q1Line.classList.contains("status-done")).toBe(true);
    expect(q1Line.getAttribute("stroke-dasharray")).toBeNull();
    expect(q3Line.getAttribute("stroke-width")).toBe("1");
    expect(q3Line.getAttribute("stroke-opacity")).toBe("0.35");
    expect(q3Line.classList.contains("status-conflict")).toBe(true);
    expect(q3Line.getAttribute("stroke-dasharray")).toBe("4 3");

    await act(async () => {
      latestDispatch({ type: "SELECT_QUESTION", questionId: "q-3" });
    });
    const [q1After, q3After] = linesOn(pages()[0]!) as [SVGPolylineElement, SVGPolylineElement];
    expect(q1After.getAttribute("stroke-width")).toBe("1");
    expect(q3After.getAttribute("stroke-width")).toBe("1.5");
    expect(q3After.getAttribute("stroke-opacity")).toBe("1");
  });

  it("答案区在下一页：本页连到页底并标「↓ 第 2 页」，第 2 页从页顶连进答案区", async () => {
    await render10e();
    const [page1, page2] = pages() as [HTMLElement, HTMLElement];
    const down = linesOn(page1)[1]!;
    expect(down.getAttribute("points")).toBe("8,70 6.4,70 6.4,100");
    const marker = page1.querySelector<HTMLElement>('[data-connector-marker="q-3"]')!;
    expect(marker.textContent).toBe("↓ 第 2 页");
    expect(marker.style.left).toBe("6.4%");
    expect(marker.getAttribute("aria-hidden")).toBe("true");
    const incoming = linesOn(page2)[0]!;
    expect(incoming.getAttribute("points")).toBe("8.4,0 8.4,7.5 10,7.5");
    expect(page2.querySelector("[data-connector-marker]")).toBeNull();
  });

  it("「显示连线」关掉：一条线、一个标记都不画", async () => {
    await render10e({ showConnectors: false });
    expect(container.querySelector("svg.answer-connectors")).toBeNull();
    expect(container.querySelector("[data-connector-marker]")).toBeNull();
    // 框照画。
    expect(container.querySelectorAll(".question-box").length).toBeGreaterThan(0);
  });
});

describe("10e：待绑定图片的框", () => {
  it("pending 画「待绑定」、ignored 画「已忽略」，bound 的不画；点框打开绑定面板（选中题的编辑框随之收起）", async () => {
    await render10e();
    const [page1, page2] = pages() as [HTMLElement, HTMLElement];
    const boxes = Array.from(page1.querySelectorAll<HTMLElement>(".loose-image-box"));
    expect(boxes.map((box) => [box.dataset.looseImageId, box.dataset.looseStatus, box.textContent])).toEqual([
      ["li-p", "pending", "待绑定"],
      ["li-i", "ignored", "已忽略"],
    ]);
    expect(boxes[0]!.classList.contains("status-pending")).toBe(true);
    expect(boxes[1]!.classList.contains("status-ignored")).toBe(true);
    expect(boxes[0]!.style.top).toBe("82%");
    expect(page2.querySelector(".loose-image-box")).toBeNull();

    expect(container.querySelector(".region-edit-box")).not.toBeNull();
    await act(async () => {
      boxes[0]!.click();
    });
    expect(latestState.selectedLooseImageId).toBe("li-p");
    expect(latestState.currentPage).toBe(1);
    expect(page1.querySelector('.loose-image-box[data-loose-image-id="li-p"]')!.classList.contains("active")).toBe(true);
    expect(container.querySelector(".region-edit-box")).toBeNull();
    expect(container.querySelector(".answer-edit-box")).toBeNull();
  });

  it("revealLooseImage：把图顶滚到视口 20% 处并在它上面播高亮；不改选中项", async () => {
    await render10e();
    const layout = stubStageLayout(82);
    await act(async () => {
      latestHandle.current?.revealLooseImage("li-p");
    });
    await act(async () => {
      flushFrames();
    });
    const page1 = layout.get(1)!;
    expect(lastScrollTop()).toBe(
      Math.round(page1.wrapperTop + WRAP_PADDING_TOP + (82 / 100) * page1.pageHeight - 0.2 * STAGE_HEIGHT),
    );
    const pulse = container.querySelector<HTMLElement>("[data-reveal-pulse]")!;
    expect(pulse.style.top).toBe("82%");
    expect(latestState.selectedLooseImageId).toBeNull();
  });
});

describe("10e：答案区可拖动", () => {
  it("选中题在当前页的答案区可拖：按下即选中（标 Del 删除），拖动改答案区、进脏标记，连线实时跟随", async () => {
    await render10e();
    stubPageRect();
    const editBox = container.querySelector<HTMLElement>('.answer-edit-box[data-answer-edit-for="q-1"]')!;
    await act(async () => {
      editBox.dispatchEvent(pointerEvent("pointerdown", { clientX: 100, clientY: 100 }));
    });
    expect(setPointerCapture).toHaveBeenCalled();
    expect(latestState.boxMode).toBe("answer");
    const selectedBox = container.querySelector<HTMLElement>(".answer-edit-box")!;
    expect(selectedBox.classList.contains("selected")).toBe(true);
    expect(selectedBox.textContent).toContain("Del 删除");
    // 题框的提示随之去掉「Del 删除」——删除键此刻删的是答案区。
    expect(container.querySelector(".region-edit-box")!.textContent).not.toContain("Del 删除");

    // 下移 40px / 1000 = +4%。
    await act(async () => {
      pages()[0]!.dispatchEvent(pointerEvent("pointermove", { clientX: 100, clientY: 140 }));
    });
    await act(async () => {
      flushFrames();
    });
    const answer = latestState.questions["q-1"]!.answerRegions[0]!;
    expect(answer.bbox.y).toBeCloseTo(50);
    expect(answer.source).toBe("manual");
    expect(latestState.dirtyQuestionIds.has("q-1")).toBe(true);
    expect(container.querySelector<HTMLElement>(".answer-edit-box")!.style.top).toBe("50%");
    // 连线的终点跟着答案区走（答案区左沿居中：50 + 10 / 2 = 55）。
    expect(linesOn(pages()[0]!)[0]!.getAttribute("points")).toBe("8,26 6.4,26 6.4,55 8,55");
    // 题框没动。
    expect(latestState.questions["q-1"]!.regions[0]!.source).toBe("auto_text");
  });

  it("点击死区：按下后不到 3px 的移动不派发任何框变更（自动框不会被一次点击翻成 manual）", async () => {
    await render10e();
    stubPageRect();
    const before = latestState.questions["q-1"]!;
    await act(async () => {
      container
        .querySelector(".region-edit-box")!
        .dispatchEvent(pointerEvent("pointerdown", { clientX: 100, clientY: 100 }));
    });
    await act(async () => {
      pages()[0]!.dispatchEvent(pointerEvent("pointermove", { clientX: 101, clientY: 101 }));
      pages()[0]!.dispatchEvent(pointerEvent("pointerup", { clientX: 101, clientY: 101 }));
    });
    await act(async () => {
      flushFrames();
    });
    expect(latestState.questions["q-1"]).toBe(before);
    expect(latestState.dirtyQuestionIds.size).toBe(0);
    expect(container.querySelector<HTMLElement>('.question-box[data-question-id="q-1"]')!.dataset.regionSource).toBe(
      "auto_text",
    );
  });
});

// ---------------------------------------------------------------------------
// docs/rebuild/10e §八.2：题图 → 题目连线、点已绑定的图回到绑定面板（决策 37/38）
// ---------------------------------------------------------------------------

/**
 * 在 10e 夹具上：
 * - li-b（第 2 页）绑到 q-2，建出的题图 a-9 被拖过（框与待绑定时不同）；
 * - li-m（第 1 页）绑成材料 m-1（成员 q-3、q-4）的图 ma-1；q-4 没有框（不画）；
 * - li-u（第 2 页）绑到第 1 页上的 q-3（图在题的后一页 → 「↑ 第 1 页」），没有建出的图（还没重取回来）。
 */
function payload8(): ReviewDocumentPayload {
  const base = payload10e();
  const q2 = base.sections[0]!.questions[1]!;
  q2.assets = [asset({ id: "a-9", pageId: "p-2", source: "rendered_crop", bbox: { x: 50, y: 66, width: 20, height: 6 } })];
  base.sections[1]!.materials = [
    {
      id: "m-1",
      sectionId: "s-2",
      ordinal: 0,
      content: "",
      pageNumber: 1,
      regions: [],
      origin: "manual",
      questionIds: ["q-3", "q-4"],
      assets: [{ id: "ma-1", pageNumber: 1, bbox: { x: 60, y: 10, width: 20, height: 6 } }],
    },
  ];
  base.looseImages = [
    ...base.looseImages!,
    {
      id: "li-m",
      pageNumber: 1,
      bbox: { x: 60, y: 10, width: 20, height: 6 },
      status: "bound",
      reason: "cued_next_stem",
      candidates: [],
      boundQuestionId: null,
      boundMaterialId: "m-1",
      boundAssetId: "ma-1",
    },
    {
      id: "li-u",
      pageNumber: 2,
      bbox: { x: 10, y: 80, width: 30, height: 6 },
      status: "bound",
      reason: "after_answer",
      candidates: [],
      boundQuestionId: "q-3",
      boundMaterialId: null,
      boundAssetId: null,
    },
  ];
  return base;
}

async function render8(props: { showConnectors?: boolean } = {}) {
  stageProps = props;
  payloadFactory = payload8;
  await act(async () => {
    root.render(createElement(Harness10e));
  });
}

function imageLinesOn(page: HTMLElement): SVGPolylineElement[] {
  return Array.from(page.querySelectorAll<SVGPolylineElement>("svg.answer-connectors polyline.image-connector"));
}

describe("10e §八.2.3：题图 → 题目连线", () => {
  it("与答案区连线同一层 SVG、另一个类；右侧括号形，从图的当前框（拖过的题图）出发；材料连到每道有框的成员", async () => {
    await render8();
    const [page1, page2] = pages() as [HTMLElement, HTMLElement];
    // 答案区连线不受影响。
    expect(linesOn(page1).map((line) => line.dataset.connectorFor)).toEqual(["q-1", "q-3"]);
    expect(page1.querySelectorAll("svg.answer-connectors")).toHaveLength(1);

    const page2Lines = imageLinesOn(page2);
    expect(page2Lines.map((line) => [line.dataset.imageConnectorFor, line.dataset.imageConnectorTo ?? null])).toEqual([
      ["li-b", "q-2"],
      ["li-u", null],
    ]);
    // a-9 右沿 70、中线 69 → 竖轨 max(70, 80) + 1.6 → 进 q-2 题框右沿 80、中线 27。
    expect(page2Lines[0]!.getAttribute("points")).toBe("70,69 81.6,69 81.6,27 80,27");
    expect(page2Lines[0]!.getAttribute("vector-effect")).toBe("non-scaling-stroke");

    // 第 1 页：材料的图 ma-1 → q-3（q-4 没有框，不画）；li-u 从页底上来进 q-3。
    const page1Lines = imageLinesOn(page1);
    expect(page1Lines.map((line) => [line.dataset.imageConnectorFor, line.getAttribute("points")])).toEqual([
      ["li-m", "80,13 93.6,13 93.6,70 92,70"],
      ["li-u", "93.6,100 93.6,70 92,70"],
    ]);
  });

  it("目标在前一页：本页连到页顶并标「↑ 第 1 页」（HTML 标记，不在 SVG 里）", async () => {
    await render8();
    const [page1, page2] = pages() as [HTMLElement, HTMLElement];
    const up = imageLinesOn(page2)[1]!;
    expect(up.getAttribute("points")).toBe("40,83 41.6,83 41.6,0");
    const marker = page2.querySelector<HTMLElement>('[data-image-connector-marker="li-u"]')!;
    expect(marker.textContent).toBe("↑ 第 1 页");
    expect(marker.classList.contains("up")).toBe(true);
    expect(marker.style.left).toBe("41.6%");
    expect(page1.querySelector("[data-image-connector-marker]")).toBeNull();
  });

  it("未选中 1px / 35%；选中目标题、打开这张图的面板、或选中它绑成的材料时 1.5px 不透明", async () => {
    await render8();
    const lineOf = (id: string) =>
      container.querySelector<SVGPolylineElement>(`polyline.image-connector[data-image-connector-for="${id}"]`)!;
    // 默认选中 q-1：没有哪张图连着它。
    expect(lineOf("li-b").getAttribute("stroke-width")).toBe("1");
    expect(lineOf("li-b").getAttribute("stroke-opacity")).toBe("0.35");
    expect(lineOf("li-b").classList.contains("active")).toBe(false);

    await act(async () => {
      latestDispatch({ type: "SELECT_QUESTION", questionId: "q-2" });
    });
    expect(lineOf("li-b").getAttribute("stroke-width")).toBe("1.5");
    expect(lineOf("li-b").getAttribute("stroke-opacity")).toBe("1");
    expect(lineOf("li-b").classList.contains("active")).toBe(true);
    expect(lineOf("li-m").classList.contains("active")).toBe(false);

    await act(async () => {
      latestDispatch({ type: "SELECT_LOOSE_IMAGE", looseImageId: "li-m" });
    });
    expect(lineOf("li-m").classList.contains("active")).toBe(true);
    expect(lineOf("li-b").classList.contains("active")).toBe(false);

    await act(async () => {
      latestDispatch({ type: "SELECT_MATERIAL", materialId: "m-1" });
    });
    expect(lineOf("li-m").getAttribute("stroke-width")).toBe("1.5");
    expect(lineOf("li-u").getAttribute("stroke-width")).toBe("1");
  });

  it("拖动那张题图：连线的起点逐帧跟着走", async () => {
    await render8();
    stubPageRect();
    await act(async () => {
      latestDispatch({ type: "SELECT_ASSET", questionId: "q-2", assetId: "a-9" });
    });
    const editBox = container.querySelector<HTMLElement>(".exam-page.current .asset-box:not(.asset-box-passive)")!;
    await act(async () => {
      editBox.dispatchEvent(pointerEvent("pointerdown", { clientX: 100, clientY: 100 }));
    });
    // 下移 40px / 1000 = +4%。
    await act(async () => {
      pages()[1]!.dispatchEvent(pointerEvent("pointermove", { clientX: 100, clientY: 140 }));
    });
    await act(async () => {
      flushFrames();
    });
    const line = container.querySelector<SVGPolylineElement>('polyline.image-connector[data-image-connector-for="li-b"]')!;
    expect(line.getAttribute("points")).toBe("70,73 81.6,73 81.6,27 80,27");
  });

  it("「显示连线」关掉：题图连线与标记也不画", async () => {
    await render8({ showConnectors: false });
    expect(container.querySelector("polyline.image-connector")).toBeNull();
    expect(container.querySelector("[data-image-connector-marker]")).toBeNull();
  });
});

describe("10e §八.2.2：点页面上已绑定的图回到绑定面板", () => {
  it("从待绑定图片绑过来的题图：点了打开那张图的绑定面板（不选中题图），框加粗；普通题图照旧选中", async () => {
    await render8();
    const bound = container.querySelector<HTMLElement>('.asset-box-passive[data-loose-bound-asset="li-b"]')!;
    expect(bound.classList.contains("from-loose")).toBe(true);
    expect(bound.getAttribute("aria-label")).toContain("点击修改绑定");
    await act(async () => {
      bound.click();
    });
    expect(latestState.selectedLooseImageId).toBe("li-b");
    expect(latestState.selectedAssetId).toBeNull();
    expect(latestState.currentPage).toBe(2);
    expect(
      container.querySelector('.asset-box-passive[data-loose-bound-asset="li-b"]')!.classList.contains("active"),
    ).toBe(true);

    // 普通题图（a-1 不是从待绑定图片来的）：照旧选中它。
    const ordinary = Array.from(container.querySelectorAll<HTMLElement>(".asset-box-passive")).find(
      (element) => !element.dataset.looseBoundAsset,
    )!;
    await act(async () => {
      ordinary.click();
    });
    expect(latestState.selectedLooseImageId).toBeNull();
    expect(latestState.boxMode).toBe("asset");
  });

  it("从待绑定图片绑过来的材料的图：点了打开绑定面板而不是材料面板", async () => {
    await render8();
    await act(async () => {
      container.querySelector<HTMLElement>('.material-asset-box[data-loose-bound-asset="li-m"]')!.click();
    });
    expect(latestState.selectedLooseImageId).toBe("li-m");
    expect(latestState.selectedMaterialId).toBeNull();
    expect(
      container.querySelector('.material-asset-box[data-loose-bound-asset="li-m"]')!.classList.contains("active"),
    ).toBe(true);
  });

  it("revealLooseImage 定位已绑定的图：滚到它现在的框（拖过的题图）并在那里高亮", async () => {
    await render8();
    const layout = stubStageLayout(82);
    await act(async () => {
      latestHandle.current?.revealLooseImage("li-b");
    });
    await act(async () => {
      flushFrames();
    });
    const page2 = layout.get(2)!;
    expect(lastScrollTop()).toBe(
      Math.round(page2.wrapperTop + WRAP_PADDING_TOP + (66 / 100) * page2.pageHeight - 0.2 * STAGE_HEIGHT),
    );
    const pulse = pages()[1]!.querySelector<HTMLElement>("[data-reveal-pulse]")!;
    expect(pulse.style.top).toBe("66%");
  });
});
