// @vitest-environment happy-dom
/**
 * `DiffPanel` 的差异处置契约（docs/plan/10 §3.5、docs/rebuild/10 §2.4b）。
 *
 * 钉四件事：
 *
 * 1. 未处理的差异一行一个，**两路的值都在**、相似度按 `toFixed(2)` 显示。
 * 2. 已处理的差异**折叠进 `已判定` 的 `<details>`**（默认收起），不再出现在 `.diff-rows`。
 * 3. `用文字层`/`用视觉` 各派发一条 `RESOLVE_CONFLICT_FIELD`，`field` 就是那一行的字段。
 * 4. 批量采纳**先确认**（09c：`useConfirm` 的「采纳全部」对话框），确认后才派发 `ADOPT_ALL`，且**全程零网络请求**
 *    （逐题 PATCH 会打爆请求数，落库是 Task 18 的批量保存）。
 *
 * 题目 fixture 走 `initReviewState` 注水（连 hydrate 的 `fieldDiff` 映射一并覆盖），
 * 只有「已处理」的那条在被测组件外手工加上 `resolution`——服务端从不返回 resolution。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { domMax } from "motion/react";

import type { components } from "@jianti/api-client";
import { UiProviders } from "@jianti/ui";
import { cancelIn, confirmIn, dialogByTitle } from "@jianti/ui/test-utils";

import { DiffPanel } from "./DiffPanel";
import {
  initReviewState,
  type FieldDiffEntry,
  type ReviewDocumentPayload,
  type ReviewQuestion,
} from "./reviewMachine";

type WireDiff = components["schemas"]["QuestionDiffField"];

const REGION = { x: 8, y: 8, width: 84, height: 36 };

function payload(fieldDiff: WireDiff[]): ReviewDocumentPayload {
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
        questions: [
          {
            id: "q-1",
            documentId: "doc-1",
            sectionId: "s-1",
            folderId: null,
            visibility: "private",
            number: "1",
            type: "single",
            stem: "题干",
            options: null,
            answer: "A",
            answerSource: null,
            answerStatus: "present",
            analysis: "",
            score: 5,
            pageNumber: 1,
            bbox: REGION,
            regions: [
              { id: "r-1", pageId: "p-1", pageNumber: 1, position: 0, bbox: REGION, source: "manual", part: "question" },
            ],
            assets: [],
            tags: [],
            status: "pending",
            needsHumanReview: false,
            confidence: 0.9,
            agreement: "conflict",
            fieldDiff,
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
      conflictCount: 1,
      pendingCount: 1,
      questionCount: 1,
      textOnlyCount: 0,
      visionOnlyCount: 0,
      visionSingleCount: 0,
    },
  };
}

/** 注水出一道题（hydrate 走真实映射），返回客户端投影。 */
function hydrated(fieldDiff: WireDiff[]): ReviewQuestion {
  const state = initReviewState(payload(fieldDiff));
  return state.questions["q-1"]!;
}

function withResolved(question: ReviewQuestion, field: string, resolution: FieldDiffEntry["resolution"]) {
  return {
    ...question,
    fieldDiffs: question.fieldDiffs.map((entry) =>
      entry.field === field ? { ...entry, resolution } : entry,
    ),
  };
}

const STEM_DIFF: WireDiff = {
  field: "stem",
  textValue: "文字层读到的题干",
  visionValue: "视觉读到的题干",
  similarity: 0.42,
  suspicious: false,
};
const ANSWER_DIFF: WireDiff = { field: "answer", textValue: "A", visionValue: "B", similarity: 0.9, suspicious: false };
/**
 * 真实的 `options` 差异形状——服务端 `crossvalidate.py` 把它序列化成
 * `tuple((o.key, o.content) …)`，即 **`[key, content]` 二元组的数组**（`[["A","1"], …]`），
 * 不是 `{key, content}` 对象。这条 fixture 故意用线上形状，钉死格式化走二元组分支。
 */
const OPTIONS_DIFF: WireDiff = {
  field: "options",
  textValue: [
    ["A", "1"],
    ["B", "2"],
  ],
  visionValue: [
    ["A", "1"],
    ["B", "3"],
  ],
  similarity: 0.5,
  suspicious: false,
};

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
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

/** 09c：确认框走 `useConfirm`，挂载处包 `UiProviders`。 */
function withUi(node: ReactNode) {
  return createElement(UiProviders, { motionFeatures: domMax, children: node });
}

async function render(question: ReviewQuestion, dispatch: (action: unknown) => void) {
  await act(async () => {
    root.render(withUi(createElement(DiffPanel, { question, dispatch: dispatch as never })));
  });
}

describe("DiffPanel", () => {
  it("未处理的差异并排显示两路的值与相似度", async () => {
    const question = hydrated([STEM_DIFF]);
    await render(question, vi.fn());

    const row = container.querySelector<HTMLElement>('.diff-row[data-field="stem"]')!;
    expect(row.querySelector(".diff-row-head strong")!.textContent).toBe("题干");
    expect(row.querySelector(".diff-similarity")!.textContent).toBe("相似度 0.42");

    const text = row.querySelector(".diff-value-text")!;
    expect(text.querySelector("b")!.textContent).toBe("文字层");
    expect(text.querySelector("span")!.textContent).toBe("文字层读到的题干");

    const vision = row.querySelector(".diff-value-vision")!;
    expect(vision.querySelector("b")!.textContent).toBe("视觉");
    expect(vision.querySelector("span")!.textContent).toBe("视觉读到的题干");

    // 一行一个字段——两条差异就是两行，没有多余行。
    const question2 = hydrated([STEM_DIFF, ANSWER_DIFF]);
    await render(question2, vi.fn());
    expect(container.querySelectorAll(".diff-row")).toHaveLength(2);
  });

  it("选项差异按服务端的 [key, content] 二元组格式化成「A. 内容」", async () => {
    const question = hydrated([OPTIONS_DIFF]);
    await render(question, vi.fn());

    const row = container.querySelector<HTMLElement>('.diff-row[data-field="options"]')!;
    // 死代码回归：曾按 {key, content} 对象判断，线上是二元组 → 一路递归 join 成 "A  1  B  2"。
    expect(row.querySelector(".diff-value-text span")!.textContent).toBe("A. 1  B. 2");
    expect(row.querySelector(".diff-value-vision span")!.textContent).toBe("A. 1  B. 3");
  });

  it("已处理的差异收进 已判定 的 disclosure，未处理区不再出现", async () => {
    const question = withResolved(hydrated([STEM_DIFF, ANSWER_DIFF]), "answer", "text");
    await render(question, vi.fn());

    // 未处理区只剩 stem。
    expect(container.querySelectorAll(".diff-row")).toHaveLength(1);
    expect(container.querySelector('.diff-row[data-field="answer"]')).toBeNull();

    const details = container.querySelector<HTMLDetailsElement>("details.diff-agreed")!;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false); // 默认收起
    // 后端只在「不一致」时发 FieldDiff，所以这里装的是教师已裁决的条目——不是服务端已一致的字段。
    expect(details.querySelector("summary")!.textContent).toContain("已判定（1）");

    const agreedRow = details.querySelector<HTMLElement>('.diff-agreed-row[data-field="answer"]')!;
    expect(agreedRow.querySelector("strong")!.textContent).toBe("答案");

    // 没有已处理条目时，不渲染 disclosure。
    await render(hydrated([STEM_DIFF]), vi.fn());
    expect(container.querySelector("details.diff-agreed")).toBeNull();
  });

  it("用文字层 / 用视觉各自派发 RESOLVE_CONFLICT_FIELD（field 与 resolution 都对）", async () => {
    const question = hydrated([STEM_DIFF, ANSWER_DIFF]);
    const dispatch = vi.fn();
    await render(question, dispatch);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('.diff-row[data-field="stem"] [data-diff-action="text"]')!
        .click();
    });
    expect(dispatch).toHaveBeenCalledWith({
      type: "RESOLVE_CONFLICT_FIELD",
      questionId: "q-1",
      field: "stem",
      resolution: "text",
      value: undefined,
    });

    dispatch.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('.diff-row[data-field="answer"] [data-diff-action="vision"]')!
        .click();
    });
    expect(dispatch).toHaveBeenCalledWith({
      type: "RESOLVE_CONFLICT_FIELD",
      questionId: "q-1",
      field: "answer",
      resolution: "vision",
      value: undefined,
    });
  });

  it("手工修正：展开输入框后「应用」派发 manual + 草稿值", async () => {
    const question = hydrated([STEM_DIFF]);
    const dispatch = vi.fn();
    await render(question, dispatch);

    // 未点「手工修正」前没有输入框。
    expect(container.querySelector(".diff-manual")).toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-diff-action="manual"]')!.click();
    });
    const input = container.querySelector<HTMLInputElement>(
      '[aria-label="题干手工修正内容"]',
    )!;
    // 草稿预填文字层的值，教师在其上改。
    expect(input.value).toBe("文字层读到的题干");

    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(input, "我自己写的题干");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-diff-action="manual-apply"]')!.click();
    });
    expect(dispatch).toHaveBeenCalledWith({
      type: "RESOLVE_CONFLICT_FIELD",
      questionId: "q-1",
      field: "stem",
      resolution: "manual",
      value: "我自己写的题干",
    });
  });

  it("批量采纳：先确认，确认后派发 ADOPT_ALL，且不发任何网络请求", async () => {
    const question = hydrated([STEM_DIFF, ANSWER_DIFF]);
    const dispatch = vi.fn();

    await render(question, dispatch);

    // 取消 → 什么都不做。
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-diff-batch="text"]')!.click();
    });
    expect(dialogByTitle("采纳全部").textContent).toContain("将本卷所有未处理的差异字段统一采纳「文字层」的取值？");
    await cancelIn("采纳全部");
    expect(dispatch).not.toHaveBeenCalled();

    // 确认 → 只派发一条 ADOPT_ALL。
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-diff-batch="vision"]')!.click();
    });
    expect(dialogByTitle("采纳全部").textContent).toContain("将本卷所有未处理的差异字段统一采纳「视觉」的取值？");
    await confirmIn("采纳全部");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith({ type: "ADOPT_ALL", source: "vision" });

    // 关键：批量采纳绝不在这里逐题发请求（落库是 Task 18 的批量保存）。
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("DiffPanel · 10d 收起态（差异面板只在冲突题上默认展开）", () => {
  it("defaultExpanded=false：只留标题行（带未处理条数）与展开按钮，点开后行与批量按钮出现", async () => {
    const dispatch = vi.fn();
    await act(async () => {
      root.render(
        withUi(
          createElement(DiffPanel, {
            question: hydrated([STEM_DIFF, ANSWER_DIFF]),
            dispatch: dispatch as never,
            defaultExpanded: false,
          }),
        ),
      );
    });
    const toggle = container.querySelector<HTMLButtonElement>("[data-diff-toggle]")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("2 处待处理");
    expect(container.querySelector(".diff-panel")!.classList.contains("collapsed")).toBe(true);
    expect(container.querySelector(".diff-rows")).toBeNull();
    expect(container.querySelector("[data-diff-batch]")).toBeNull();

    await act(async () => {
      toggle.click();
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelectorAll(".diff-row")).toHaveLength(2);
    expect(container.querySelector('[data-diff-batch="text"]')).not.toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("缺省（defaultExpanded 不传）照旧展开；全部处理完时标题写「已全部处理」", async () => {
    await render(withResolved(hydrated([ANSWER_DIFF]), "answer", "text"), vi.fn());
    const toggle = container.querySelector<HTMLButtonElement>("[data-diff-toggle]")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toContain("已全部处理");
    expect(container.querySelector("details.diff-agreed")).not.toBeNull();
  });
});

describe("DiffPanel · 10d §五 可疑纠正", () => {
  it("服务端标了 suspicious 的差异行带「可疑纠正」，其余行没有", async () => {
    await render(hydrated([{ ...STEM_DIFF, suspicious: true }, ANSWER_DIFF]), vi.fn());
    const stem = container.querySelector<HTMLElement>('.diff-row[data-field="stem"]')!;
    const answer = container.querySelector<HTMLElement>('.diff-row[data-field="answer"]')!;
    expect(stem.querySelector("[data-diff-suspicious]")!.textContent).toBe("可疑纠正");
    expect(answer.querySelector("[data-diff-suspicious]")).toBeNull();
  });
});
