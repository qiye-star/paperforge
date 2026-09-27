// @vitest-environment happy-dom
/**
 * `QuestionCard`（docs/rebuild/11 Task 14）的展示契约。覆盖 brief 列出的每一项：
 * 徽标（变式/审校三种/无答案/含图/AI 标签角标）、来源行（单来源/另见 N 份/答案不一致/链接带
 * `?question=`/合成文档无链接/设为主版本与拆开回调）、答案图只在解析里（不在题面）、选项图按
 * `optionKey` 归位、材料折叠与「选中整组」回调、四种置灰原因的文案与补录答案链接、编辑链接的
 * 出现条件。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";

import { QuestionCard, type BankQuestionOut, type QuestionCardProps } from "./QuestionCard";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.spyOn(window, "confirm");
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.restoreAllMocks();
});

/** 本地 2026-09-27 10:49 对应的 UTC ISO 串（同 domain 包 question-source 测试的写法）。 */
const UPLOADED_AT = new Date(2026, 8, 27, 10, 49).toISOString();

function baseQuestion(): BankQuestionOut {
  return {
    id: "q-main",
    documentId: "doc-1",
    sectionId: "section-1",
    number: "5",
    type: "single",
    stem: "5. 已知 $x=1$，求值。",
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
        questionId: "q-main",
        documentId: "doc-1",
        documentName: "2021答案.pdf",
        sectionLabel: "数学部分",
        number: "5",
        uploadedAt: UPLOADED_AT,
        sourceRemoved: false,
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

function props(over: Partial<QuestionCardProps> = {}): QuestionCardProps {
  return {
    question: baseQuestion(),
    selected: false,
    expanded: false,
    onToggleSelect: vi.fn(),
    onToggleExpand: vi.fn(),
    onGenerateVariation: vi.fn(),
    onSelectGroup: vi.fn(),
    onSetMain: vi.fn(),
    onOptOut: vi.fn(),
    ...over,
  };
}

async function render(value: QuestionCardProps): Promise<void> {
  await act(async () => {
    root.render(createElement(MemoryRouter, { initialEntries: ["/bank"] }, createElement(QuestionCard, value)));
  });
}

async function click(element: Element | null): Promise<void> {
  if (!element) throw new Error("click: 元素不存在");
  await act(async () => {
    (element as HTMLElement).click();
  });
}

describe("QuestionCard 徽标", () => {
  it("isVariation 时显示「AI 变式」", async () => {
    await render(props({ question: { ...baseQuestion(), isVariation: true } }));
    expect(container.querySelector(".variation-badge")!.textContent).toContain("AI 变式");
  });

  it("multi_agent + revised → 「审校后修订」", async () => {
    await render(
      props({
        question: {
          ...baseQuestion(),
          variation: {
            difficulty: "similar",
            changeNote: "改了数值",
            reviewStatus: "revised",
            review: { mode: "multi_agent", status: "revised", score: 88, issues: [], reviewer: null },
          },
        },
      }),
    );
    expect(container.querySelector(".variation-review-badge")!.textContent).toContain("审校后修订");
  });

  it("multi_agent（非 revised）→ 「双 Agent 审校」", async () => {
    await render(
      props({
        question: {
          ...baseQuestion(),
          variation: {
            difficulty: "similar",
            changeNote: "",
            reviewStatus: "passed",
            review: { mode: "multi_agent", status: "passed", score: 95, issues: [], reviewer: null },
          },
        },
      }),
    );
    expect(container.querySelector(".variation-review-badge")!.textContent).toContain("双 Agent 审校");
  });

  it("rules → 「规则校验」", async () => {
    await render(
      props({
        question: {
          ...baseQuestion(),
          variation: {
            difficulty: "similar",
            changeNote: "",
            reviewStatus: "rules_passed",
            review: { mode: "rules", status: "rules_passed", score: null, issues: [], reviewer: null },
          },
        },
      }),
    );
    expect(container.querySelector(".variation-review-badge.rules")!.textContent).toContain("规则校验");
  });

  it("answerStatus = missing → 无答案浅色标记", async () => {
    await render(props({ question: { ...baseQuestion(), answerStatus: "missing" } }));
    expect(container.querySelector("[data-answer-missing]")!.textContent).toBe("无答案");
  });

  it("answerStatus = present → 不显示无答案标记", async () => {
    await render(props());
    expect(container.querySelector("[data-answer-missing]")).toBeNull();
  });

  it("有题图 → 「含图」", async () => {
    await render(
      props({
        question: {
          ...baseQuestion(),
          assets: [{ id: "a1", role: "question", optionKey: null, kind: "figure", label: "图1", imageUrl: "/a1.png" }],
        },
      }),
    );
    expect(container.querySelector(".has-image")!.textContent).toContain("含图");
  });

  it("标签：前 3 个 #tag + 第 4 个起折叠成 +N，source = ai 的带 AI 角标", async () => {
    await render(
      props({
        question: {
          ...baseQuestion(),
          tags: [
            { id: "t1", name: "函数", source: "manual" },
            { id: "t2", name: "导数", source: "ai" },
            { id: "t3", name: "极限", source: "manual" },
            { id: "t4", name: "积分", source: "manual" },
          ],
        },
      }),
    );
    const tagEls = Array.from(container.querySelectorAll(".question-tag"));
    expect(tagEls.map((el) => el.textContent)).toEqual(["#函数", "#导数AI", "#极限", "+1"]);
    expect(tagEls[1]!.querySelector("sup")!.textContent).toBe("AI");
    expect(tagEls[0]!.querySelector("sup")).toBeNull();
  });
});

describe("QuestionCard 来源行", () => {
  it("单来源：只显示 formatQuestionSource(sources[0])，没有「另见」按钮", async () => {
    await render(props());
    const row = container.querySelector(".question-source-row")!;
    expect(row.textContent).toContain("2021答案 · 数学部分 · 第 5 题");
    expect(row.textContent).toContain("9月27日 10:49 上传");
    expect(row.querySelector("[data-question-source-toggle]")).toBeNull();
  });

  it("多来源：折叠成「另见 N 份」，展开后列出其余来源（不含主版本自己）", async () => {
    const question: BankQuestionOut = {
      ...baseQuestion(),
      sources: [
        baseQuestion().sources![0]!,
        {
          questionId: "q-other",
          documentId: "doc-2",
          documentName: "2021试卷.pdf",
          sectionLabel: "数学部分",
          number: "5",
          uploadedAt: UPLOADED_AT,
          sourceRemoved: false,
          hasAnswer: false,
        },
      ],
      merge: { groupId: "g-1", mainQuestionId: "q-main", isMain: true, pinned: false, answersDisagree: false },
    };
    await render(props({ question }));
    const toggle = container.querySelector<HTMLButtonElement>("[data-question-source-toggle]")!;
    expect(toggle.textContent).toContain("另见 1 份");
    expect(container.querySelector("[data-question-source-others]")).toBeNull();

    await click(toggle);
    const others = container.querySelectorAll("[data-question-source-other]");
    expect(others).toHaveLength(1);
    expect(others[0]!.textContent).toContain("2021试卷");
  });

  it("merge.answersDisagree 时标「各来源答案不一致」", async () => {
    const question: BankQuestionOut = {
      ...baseQuestion(),
      merge: { groupId: "g-1", mainQuestionId: "q-main", isMain: true, pinned: false, answersDisagree: true },
    };
    await render(props({ question }));
    expect(container.querySelector("[data-source-answers-disagree]")!.textContent).toBe("各来源答案不一致");
  });

  it("来源链接指向 reviewRoutePath(documentId) + ?question=questionId", async () => {
    await render(props());
    const link = container.querySelector<HTMLAnchorElement>('[data-question-source-link="q-main"]')!;
    expect(link.tagName).toBe("A");
    expect(link.getAttribute("href")).toBe("/documents/doc-1/review?question=q-main");
  });

  it("生成的合成文档（自己所在文档 origin = generated）：来源不给链接，纯文字", async () => {
    const question: BankQuestionOut = {
      ...baseQuestion(),
      document: { ...baseQuestion().document, origin: "generated" },
      isVariation: true,
    };
    await render(props({ question }));
    const el = container.querySelector('[data-question-source-link="q-main"]')!;
    expect(el.tagName).toBe("SPAN");
  });

  it("展开的其余来源：非主版本给「设为主版本」，每条都给「拆开」；确认后才回调", async () => {
    const question: BankQuestionOut = {
      ...baseQuestion(),
      sources: [
        baseQuestion().sources![0]!,
        {
          questionId: "q-other",
          documentId: "doc-2",
          documentName: "2021试卷.pdf",
          sectionLabel: "数学部分",
          number: "5",
          uploadedAt: UPLOADED_AT,
          sourceRemoved: false,
          hasAnswer: false,
        },
      ],
      merge: { groupId: "g-1", mainQuestionId: "q-main", isMain: true, pinned: false, answersDisagree: false },
    };
    const value = props({ question });
    await render(value);
    await click(container.querySelector("[data-question-source-toggle]"));

    const setMainButton = container.querySelector<HTMLButtonElement>('[data-source-set-main="q-other"]')!;
    await click(setMainButton);
    expect(value.onSetMain).toHaveBeenCalledWith("q-other");

    (window.confirm as ReturnType<typeof vi.fn>).mockReturnValueOnce(false);
    await click(container.querySelector('[data-source-optout="q-other"]'));
    expect(value.onOptOut).not.toHaveBeenCalled();

    (window.confirm as ReturnType<typeof vi.fn>).mockReturnValueOnce(true);
    await click(container.querySelector('[data-source-optout="q-other"]'));
    expect(value.onOptOut).toHaveBeenCalledWith("q-other");
  });

  it("本卡片就是主版本时：展开的其余来源都不是主版本，仍然各给一个「设为主版本」", async () => {
    // 服务端保证 sources[0] 恒为主版本（load_provenance），本卡片是主版本时其余来源必然都不是——
    // 这里确认「非主版本给设为主版本」在这个真实分支下确实生效，不是恰好没触发。
    const question: BankQuestionOut = {
      ...baseQuestion(),
      id: "q-main",
      sources: [
        baseQuestion().sources![0]!,
        {
          questionId: "q-other",
          documentId: "doc-2",
          documentName: "2021试卷.pdf",
          sectionLabel: "数学部分",
          number: "5",
          uploadedAt: UPLOADED_AT,
          sourceRemoved: false,
          hasAnswer: true,
        },
      ],
      merge: { groupId: "g-1", mainQuestionId: "q-main", isMain: true, pinned: false, answersDisagree: false },
    };
    await render(props({ question }));
    await click(container.querySelector("[data-question-source-toggle]"));
    expect(container.querySelector('[data-source-set-main="q-other"]')).not.toBeNull();
    expect(container.querySelector('[data-source-optout="q-other"]')).not.toBeNull();
  });
});

describe("QuestionCard 展开区", () => {
  it("答案图（role=answer）只出现在解析区，不出现在题面图集", async () => {
    const question: BankQuestionOut = {
      ...baseQuestion(),
      analysis: "解析正文",
      assets: [
        { id: "qa1", role: "question", optionKey: null, kind: "figure", label: "题图", imageUrl: "/q.png" },
        { id: "aa1", role: "answer", optionKey: null, kind: "figure", label: "解析图", imageUrl: "/a.png" },
      ],
    };
    await render(props({ question, expanded: true }));
    const details = container.querySelector(".question-details")!;
    // happy-dom 的 querySelector 不支持 `:scope`——题面图集在 DOM 顺序上排在解析区之前，取第一个即可。
    const topGallery = details.querySelector(".bank-question-assets")!;
    expect(topGallery.querySelector('img[src="/a.png"]')).toBeNull();
    expect(topGallery.querySelector('img[src="/q.png"]')).not.toBeNull();
    const answerGallery = details.querySelector("[data-answer-assets]")!;
    expect(answerGallery.querySelector('img[src="/a.png"]')).not.toBeNull();
  });

  it("选项图按 optionKey 放进对应选项", async () => {
    const question: BankQuestionOut = {
      ...baseQuestion(),
      options: [
        { key: "A", content: "选项 A" },
        { key: "B", content: "选项 B" },
      ],
      assets: [{ id: "oa1", role: "option", optionKey: "B", kind: "figure", label: "B图", imageUrl: "/b.png" }],
    };
    await render(props({ question, expanded: true }));
    const options = Array.from(container.querySelectorAll(".bank-options > span"));
    expect(options[0]!.querySelector("img")).toBeNull();
    expect(options[1]!.querySelector("img")!.getAttribute("src")).toBe("/b.png");
  });

  it("变式说明：有 changeNote 用它，没有则「基于原题生成」", async () => {
    await render(
      props({
        question: {
          ...baseQuestion(),
          variation: { difficulty: "similar", changeNote: "", reviewStatus: null, review: null },
        },
        expanded: true,
      }),
    );
    expect(container.querySelector(".variation-note")!.textContent).toContain("基于原题生成");
  });

  it("材料折叠：有 material 时题干上方出现「阅读材料」，「选中整组」回调带 memberQuestionIds", async () => {
    const question: BankQuestionOut = {
      ...baseQuestion(),
      material: { id: "m-1", content: "材料正文", assets: [], memberQuestionIds: ["q-main", "q-2", "q-3"] },
    };
    const value = props({ question });
    await render(value);
    const details = container.querySelector<HTMLDetailsElement>("[data-question-material]")!;
    expect(details.querySelector("summary")!.textContent).toBe("阅读材料");
    // 题干上方：material 节点在 DOM 中位于 .question-stem 之前。
    const stem = container.querySelector(".question-stem")!;
    expect(details.compareDocumentPosition(stem) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 「选中整组」不嵌在 <details> 里——原生折叠收起时不会跟着被隐藏。
    expect(details.querySelector("[data-select-group]")).toBeNull();

    await click(container.querySelector("[data-select-group]"));
    expect(value.onSelectGroup).toHaveBeenCalledWith(["q-main", "q-2", "q-3"]);
  });
});

describe("QuestionCard 生成变式置灰", () => {
  const cases: Array<[NonNullable<BankQuestionOut["variationBlockedReason"]>, string]> = [
    ["not_approved", "复核后可生成"],
    ["needs_review", "复核后可生成"],
    ["is_variation", "已是变式"],
    ["answer_missing", "本题暂无答案，无法生成变式。可先通过答案补录补齐"],
  ];

  for (const [reason, title] of cases) {
    it(`variationBlockedReason = ${reason} → 按钮置灰，title = ${title}`, async () => {
      await render(props({ question: { ...baseQuestion(), variationBlockedReason: reason } }));
      const button = container.querySelector<HTMLButtonElement>(".question-actions .row-action")!;
      expect(button.disabled).toBe(true);
      expect(button.title).toBe(title);
    });
  }

  it("answer_missing 时额外给「去补录答案」链接，指向 /?answerImport={documentId}", async () => {
    await render(props({ question: { ...baseQuestion(), variationBlockedReason: "answer_missing" } }));
    const link = Array.from(container.querySelectorAll("a")).find((a) => a.textContent === "去补录答案")!;
    expect(link.getAttribute("href")).toBe("/?answerImport=doc-1");
  });

  it("其余三种置灰原因不显示补录链接", async () => {
    await render(props({ question: { ...baseQuestion(), variationBlockedReason: "is_variation" } }));
    expect(Array.from(container.querySelectorAll("a")).find((a) => a.textContent === "去补录答案")).toBeUndefined();
  });

  it("variationBlockedReason = null 时按钮可用、没有 title", async () => {
    const value = props();
    await render(value);
    const button = container.querySelector<HTMLButtonElement>(".question-actions .row-action")!;
    expect(button.disabled).toBe(false);
    expect(button.title).toBe("");
    await click(button);
    expect(value.onGenerateVariation).toHaveBeenCalledTimes(1);
  });
});

describe("QuestionCard 编辑链接", () => {
  it("origin = original 且未移除原卷 → 显示编辑链接", async () => {
    await render(props());
    const link = Array.from(container.querySelectorAll("a")).find((a) => a.textContent?.includes("编辑"));
    expect(link).not.toBeUndefined();
    expect(link!.getAttribute("href")).toBe("/documents/doc-1/review");
  });

  it("origin = generated → 不显示编辑链接", async () => {
    await render(props({ question: { ...baseQuestion(), document: { ...baseQuestion().document, origin: "generated" } } }));
    expect(Array.from(container.querySelectorAll("a")).find((a) => a.textContent?.includes("编辑"))).toBeUndefined();
  });

  it("原卷已移除 → 不显示编辑链接", async () => {
    await render(props({ question: { ...baseQuestion(), document: { ...baseQuestion().document, sourceRemoved: true } } }));
    expect(Array.from(container.querySelectorAll("a")).find((a) => a.textContent?.includes("编辑"))).toBeUndefined();
  });
});

describe("QuestionCard 选择与展开", () => {
  it("选择框点击回调、展开态切换题干展开样式", async () => {
    const value = props();
    await render(value);
    await click(container.querySelector(".question-check"));
    expect(value.onToggleSelect).toHaveBeenCalledTimes(1);

    await click(container.querySelector(".question-stem"));
    expect(value.onToggleExpand).toHaveBeenCalledTimes(1);
  });

  it("selected = true 时题卡带 selected 类、勾选图标出现", async () => {
    await render(props({ selected: true }));
    const card = container.querySelector(".question-card")!;
    expect(card.className).toContain("selected");
    expect(container.querySelector(".question-check svg")).not.toBeNull();
  });
});
