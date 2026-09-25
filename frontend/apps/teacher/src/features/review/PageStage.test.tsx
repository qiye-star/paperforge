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
 * 4. 点击页面指示器（翻页按钮 / 另一页的题框）会调用 `showPage`（表现为 `scrollTo` 被调用 +
 *    当前页切换），命令式句柄 `showPage` 亦然。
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
  type ReviewDocumentPayload,
  type ReviewState,
} from "./reviewMachine";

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
            regions: [{ id: "r-1", pageId: "p-1", pageNumber: 1, position: 0, bbox: REGION_1 }],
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
            regions: [{ id: "r-2", pageId: "p-2", pageNumber: 2, position: 0, bbox: REGION_2 }],
            assets: [],
            tags: [],
            status: "pending",
            needsHumanReview: false,
            confidence: 0.9,
            agreement: "both_agree",
            fieldDiff: [],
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
let latestHandle: RefObject<PageStageHandle | null>;
let frameCallbacks: Array<() => void>;
let scrollTo: ReturnType<typeof vi.fn>;
let setPointerCapture: ReturnType<typeof vi.fn>;

function flushFrames() {
  const current = frameCallbacks;
  frameCallbacks = [];
  for (const callback of current) callback();
}

function Harness() {
  const [state, dispatch] = useReducer(reviewReducer, payload(), initReviewState);
  const stageRef = useRef<PageStageHandle>(null);
  latestState = state;
  latestHandle = stageRef;
  return createElement(PageStage, { state, dispatch, ref: stageRef });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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

  it("点击另一页的题框：选中该题并 showPage（scrollTo + 当前页切换）", async () => {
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
    expect(scrollTo).toHaveBeenCalledTimes(1);
    // 可编辑框跟着移到第 2 页的 region。
    const editable = container.querySelector(".region-edit-box") as HTMLElement;
    expect(editable.style.left).toBe("10%");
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
