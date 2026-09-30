// @vitest-environment happy-dom
/**
 * `QuestionCard`（docs/rebuild/11 Task 14）的展示契约。覆盖 brief 列出的每一项：
 * 徽标（变式/审校三种/无答案/含图/AI 标签角标）、顶部元信息行（变式题不写合成文档名与「原题号」）、来源行（单来源/另见 N 份/答案不一致/链接带
 * `?question=`/合成文档无链接/主版本与其余来源各自的设为主版本与拆开回调）、答案图只在解析里
 * （不在题面）、选项图按 `optionKey` 归位、材料折叠与「选中整组」回调、四种置灰原因的文案与
 * 补录答案链接、编辑链接的出现条件。
 *
 * 挂载/点击走共享的 `features/settings/shared/domTestUtils.ts`（同 `FolderTree.test.tsx`/
 * `TeacherProfileDialog.test.tsx` 的手法）；`buttonByText` 用在单实例的文字按钮上，多个「拆开」/
 * 「设为主版本」同屏共存（主版本行 + 展开的其余来源行）时按钮文字相同、`buttonByText` 只会拿到
 * 第一个，这几处仍用 `data-source-optout`/`data-source-set-main` 属性选择器消歧——这是
 * domTestUtils 目前没有覆盖到的地方（它没有「按属性/按第 N 个」定位的辅助函数），「编辑」/
 * 「去补录答案」是 `<a>` 不是 `<button>`，`buttonByText` 也够不着，同样保留 `querySelectorAll("a")`。
 *
 * 09c：挂载改 `createUiMount`（带 UiProviders）；「拆开」的 window.confirm 桩 → 真实确认框（`confirmIn` / `cancelIn`
 * 「拆开合并卡片」）；来源链接从 `<Link>` 改成按钮、断言点击调用 `onOpenSource(cardId, sourceQuestionId)`（审核台入口
 * 挪到编辑面板，T11 覆盖）；「编辑」所有题都有（规格 7.6，行为变化）；「双 Agent 审校」→「独立审校」、标签去掉「#」、
 * 自动标签改虚线框 + title；元信息里的文档名（`.source-label`）删掉。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { MemoryRouter } from "react-router";

import { cancelIn, confirmIn, createUiMount, dialogByTitle, type UiMounted } from "@jianti/ui/test-utils";

import { buttonByText, click } from "../settings/shared/domTestUtils";
import {
  OPT_OUT_CONFIRM_MESSAGE,
  OPT_OUT_CONFIRM_TITLE,
  QuestionCard,
  type BankQuestionOut,
  type QuestionCardProps,
} from "./QuestionCard";

let mounted: UiMounted;

beforeEach(() => {
  mounted = createUiMount();
});

afterEach(async () => {
  await mounted.unmount();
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

/**
 * 变式采用后的题：住在合成文档里（名字「AI 变式 · 2021答案.pdf」、节名「AI 变式」、题号从 1 起），服务端对它
 * `sourceRemoved: true`（合成文档没有原卷，这一位兼作写锁），`generatedFrom` 是父题的出处。
 */
function generatedQuestion(): BankQuestionOut {
  const base = baseQuestion();
  return {
    ...base,
    id: "q-variation",
    documentId: "doc-generated",
    number: "1",
    isVariation: true,
    variationBlockedReason: "is_variation",
    sources: [
      {
        questionId: "q-variation",
        documentId: "doc-generated",
        documentName: "AI 变式 · 2021答案.pdf",
        sectionLabel: "AI 变式",
        number: "1",
        uploadedAt: UPLOADED_AT,
        sourceRemoved: true,
        origin: "generated",
        generatedFrom: { documentName: "2021答案.pdf", sectionLabel: "数学部分", number: "11" },
        hasAnswer: true,
      },
    ],
    document: {
      ...base.document,
      documentId: "doc-generated",
      documentName: "AI 变式 · 2021答案.pdf",
      origin: "generated",
      sourceRemoved: true,
    },
  };
}

function props(over: Partial<QuestionCardProps> = {}): QuestionCardProps {
  return {
    question: baseQuestion(),
    index: 0,
    selected: false,
    expanded: false,
    onToggleSelect: vi.fn(),
    onToggleExpand: vi.fn(),
    onGenerateVariation: vi.fn(),
    onSelectGroup: vi.fn(),
    onSetMain: vi.fn(),
    onOptOut: vi.fn(),
    onEdit: vi.fn(),
    onOpenSource: vi.fn(),
    ...over,
  };
}

async function render(value: QuestionCardProps): Promise<void> {
  await mounted.render(createElement(MemoryRouter, { initialEntries: ["/bank"] }, createElement(QuestionCard, value)));
}

describe("QuestionCard 徽标", () => {
  it("isVariation 时显示「变式题」（09b：界面不写「AI」）", async () => {
    await render(props({ question: { ...baseQuestion(), isVariation: true } }));
    expect(mounted.container.querySelector(".variation-badge")!.textContent).toContain("变式题");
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
    expect(mounted.container.querySelector(".variation-review-badge")!.textContent).toContain("审校后修订");
  });

  it("multi_agent（非 revised）→ 「独立审校」（原「双 Agent 审校」，09c §7.7）", async () => {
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
    expect(mounted.container.querySelector(".variation-review-badge")!.textContent).toContain("独立审校");
    expect(mounted.container.textContent).not.toContain("Agent");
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
    expect(mounted.container.querySelector(".variation-review-badge.rules")!.textContent).toContain("规则校验");
  });

  it("answerStatus = missing → 无答案标记（朱红浅底：需要老师处理）", async () => {
    await render(props({ question: { ...baseQuestion(), answerStatus: "missing" } }));
    const tag = mounted.container.querySelector("[data-answer-missing]")!;
    expect(tag.textContent).toBe("无答案");
    expect(tag.classList.contains("attention")).toBe(true);
  });

  it("answerStatus = present → 不显示无答案标记", async () => {
    await render(props());
    expect(mounted.container.querySelector("[data-answer-missing]")).toBeNull();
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
    expect(mounted.container.querySelector(".has-image")!.textContent).toContain("含图");
  });

  it("标签：前 3 个 + 第 4 个起折叠成 +N（不带 #），source = ai 的是虚线框 + title 说明（界面不写「AI」）", async () => {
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
    const tagEls = Array.from(mounted.container.querySelectorAll(".question-tag"));
    expect(tagEls.map((el) => el.textContent)).toEqual(["函数", "导数", "极限", "+1"]);
    expect(tagEls[1]!.classList.contains("auto")).toBe(true);
    expect(tagEls[1]!.getAttribute("title")).toBe("自动标签：审核时可以确认或去掉");
    expect(tagEls[0]!.classList.contains("auto")).toBe(false);
    expect(mounted.container.querySelector(".question-tag sup")).toBeNull();
    // 知识点小标签在来源行里（09c §7.6）
    expect(tagEls.every((el) => el.closest(".question-source-row"))).toBe(true);
  });

  it("元信息：题型类别色 · 年级 · 学科 · 卷面信息（缺项跳过）；文档名不在元信息里（来源行已有）", async () => {
    await render(props());
    const meta = mounted.container.querySelector(".question-meta")!;
    expect(meta.querySelector(".q-type")!.textContent).toBe("单选题");
    expect(meta.querySelector(".q-type")!.classList.contains("k-blue")).toBe(true);
    expect(meta.textContent).toContain("高一 · 数学");
    expect(meta.querySelector(".paper-meta")!.textContent).toBe("2021 · 华东 · 人教版 · 一中 · 期中");
    expect(meta.querySelector(".source-label")).toBeNull();
    expect(meta.textContent).not.toContain("2021答案");
    expect(mounted.container.querySelector(".question-source-row")!.textContent).toContain("2021答案");
  });
});

describe("QuestionCard 顶部元信息行", () => {
  // 09c §7.6 起文档名不在元信息里（`.source-label` 删掉，来源行已有），原先对 `.source-label` 的断言迁到 `.paper-meta`
  // 与来源行。
  it("原卷题：卷面信息后跟「· 原题号 N」，文档名在来源行", async () => {
    await render(props());
    const meta = mounted.container.querySelector(".question-meta")!;
    expect(meta.querySelector(".paper-meta")!.textContent).toBe("2021 · 华东 · 人教版 · 一中 · 期中");
    expect(meta.textContent).toContain("· 原题号 5");
    expect(mounted.container.querySelector(".question-source-row")!.textContent).toContain("2021答案");
  });

  it("变式题：不写合成文档名、不写「原题号」（那是合成文档里的序号），「变式题」只剩徽标一处", async () => {
    await render(props({ question: generatedQuestion() }));
    const meta = mounted.container.querySelector(".question-meta")!;
    expect(meta.querySelector(".paper-meta")!.textContent).toBe("2021 · 华东 · 人教版 · 一中 · 期中");
    expect(meta.querySelector(".source-label")).toBeNull();
    expect(meta.textContent).not.toContain("2021答案");
    expect(meta.querySelector(".source-question-number")).toBeNull();
    expect(meta.textContent).not.toContain("原题号");
    expect(meta.textContent!.split("变式题")).toHaveLength(2);
    expect(meta.textContent).not.toContain("AI");
  });
});

describe("QuestionCard 来源行", () => {
  it("单来源、不在合并组里：只显示 formatQuestionSource(sources[0])，没有「另见」，也没有「拆开」", async () => {
    await render(props());
    const row = mounted.container.querySelector(".question-source-row")!;
    expect(row.textContent).toContain("2021答案 · 数学部分 · 第 5 题");
    expect(row.textContent).toContain("9月27日 10:49 上传");
    expect(row.querySelector("[data-question-source-toggle]")).toBeNull();
    expect(row.querySelector('[data-source-optout="q-main"]')).toBeNull();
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
          origin: "original",
          generatedFrom: null,
          hasAnswer: false,
        },
      ],
      merge: { groupId: "g-1", mainQuestionId: "q-main", isMain: true, pinned: false, answersDisagree: false },
    };
    await render(props({ question }));
    const toggle = buttonByText(mounted.container, "另见")!;
    expect(toggle.textContent).toContain("另见 1 份");
    expect(mounted.container.querySelector("[data-question-source-others]")).toBeNull();

    await click(toggle);
    const others = mounted.container.querySelectorAll("[data-question-source-other]");
    expect(others).toHaveLength(1);
    expect(others[0]!.textContent).toContain("2021试卷");
  });

  it("merge.answersDisagree 时标「各来源答案不一致」", async () => {
    const question: BankQuestionOut = {
      ...baseQuestion(),
      merge: { groupId: "g-1", mainQuestionId: "q-main", isMain: true, pinned: false, answersDisagree: true },
    };
    await render(props({ question }));
    expect(mounted.container.querySelector("[data-source-answers-disagree]")!.textContent).toBe("各来源答案不一致");
  });

  it("来源链接是按钮：点击调用 onOpenSource(卡片 id, 来源 questionId)（审核台入口挪到编辑面板）", async () => {
    const value = props();
    await render(value);
    const link = mounted.container.querySelector<HTMLButtonElement>('[data-question-source-link="q-main"]')!;
    expect(link.tagName).toBe("BUTTON");
    expect(link.textContent).toBe("2021答案 · 数学部分 · 第 5 题");
    await click(link);
    expect(value.onOpenSource).toHaveBeenCalledWith("q-main", "q-main");
  });

  it("生成的合成文档（来源 origin = generated）：来源不给链接，纯文字", async () => {
    const value = props({ question: generatedQuestion() });
    await render(value);
    const el = mounted.container.querySelector('[data-question-source-link="q-variation"]')!;
    expect(el.tagName).toBe("SPAN");
    await click(el);
    expect(value.onOpenSource).not.toHaveBeenCalled();
  });

  it("生成的合成文档、父题已删除（generatedFrom = null）：来源不给链接，写「变式 · 源自《…》」，不写上传时间与「原卷已移除」", async () => {
    const base = generatedQuestion();
    const question: BankQuestionOut = {
      ...base,
      sources: [{ ...base.sources![0]!, generatedFrom: null }],
    };
    const value = props({ question });
    await render(value);
    const el = mounted.container.querySelector('[data-question-source-link="q-variation"]')!;
    expect(el.tagName).toBe("SPAN");
    expect(el.textContent).toBe("变式 · 源自《2021答案》");
    const row = mounted.container.querySelector(".question-source-row")!;
    expect(row.textContent).not.toContain("上传");
    expect(row.textContent).not.toContain("原卷已移除");
    expect(mounted.container.textContent).not.toContain("AI");
    await click(el);
    expect(value.onOpenSource).not.toHaveBeenCalled();
  });

  it("其余来源的链接同样是按钮 → onOpenSource(卡片 id, 那条来源的 questionId)", async () => {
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
          origin: "original",
          generatedFrom: null,
          hasAnswer: false,
        },
      ],
      merge: { groupId: "g-1", mainQuestionId: "q-main", isMain: true, pinned: false, answersDisagree: false },
    };
    const value = props({ question });
    await render(value);
    await click(buttonByText(mounted.container, "另见"));
    await click(mounted.container.querySelector('[data-question-source-link="q-other"]'));
    expect(value.onOpenSource).toHaveBeenCalledWith("q-main", "q-other");
  });

  it("变式题的来源行写父题出处 + 采用时间：不出现「AI」、不写合成文档的题号、没有「上传」「原卷已移除」", async () => {
    await render(props({ question: generatedQuestion() }));
    const row = mounted.container.querySelector(".question-source-row")!;
    expect(row.querySelector('[data-question-source-link="q-variation"]')!.textContent).toBe(
      "变式 · 源自《2021答案》第 11 题",
    );
    expect(row.textContent).not.toMatch(/AI/i);
    expect(row.querySelector("small")!.textContent).toBe("9月27日 10:49");
    expect(row.textContent).not.toContain("原卷已移除");
    expect(row.textContent).not.toContain("上传");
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
          origin: "original",
          generatedFrom: null,
          hasAnswer: false,
        },
      ],
      merge: { groupId: "g-1", mainQuestionId: "q-main", isMain: true, pinned: false, answersDisagree: false },
    };
    const value = props({ question });
    await render(value);
    await click(buttonByText(mounted.container, "另见"));

    const setMainButton = mounted.container.querySelector<HTMLButtonElement>('[data-source-set-main="q-other"]')!;
    await click(setMainButton);
    expect(value.onSetMain).toHaveBeenCalledWith("q-other");

    await click(mounted.container.querySelector('[data-source-optout="q-other"]'));
    await cancelIn(OPT_OUT_CONFIRM_TITLE);
    expect(value.onOptOut).not.toHaveBeenCalled();

    await click(mounted.container.querySelector('[data-source-optout="q-other"]'));
    await confirmIn(OPT_OUT_CONFIRM_TITLE);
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
          origin: "original",
          generatedFrom: null,
          hasAnswer: true,
        },
      ],
      merge: { groupId: "g-1", mainQuestionId: "q-main", isMain: true, pinned: false, answersDisagree: false },
    };
    await render(props({ question }));
    await click(buttonByText(mounted.container, "另见"));
    expect(mounted.container.querySelector('[data-source-set-main="q-other"]')).not.toBeNull();
    expect(mounted.container.querySelector('[data-source-optout="q-other"]')).not.toBeNull();
  });

  it("主版本这一行在合并组里时也有「拆开」，没有「设为主版本」——它已经是主版本了", async () => {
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
          origin: "original",
          generatedFrom: null,
          hasAnswer: true,
        },
      ],
      merge: { groupId: "g-1", mainQuestionId: "q-main", isMain: true, pinned: false, answersDisagree: false },
    };
    await render(props({ question }));
    // 主版本这一行常显，不需要先展开「另见」。
    expect(mounted.container.querySelector('[data-source-set-main="q-main"]')).toBeNull();
    const optOutMain = mounted.container.querySelector<HTMLButtonElement>('[data-source-optout="q-main"]')!;
    expect(optOutMain).not.toBeNull();
  });

  it("点主版本行的「拆开」：先确认（标题「拆开合并卡片」、文案原样），取消不回调、确认才回调 onOptOut(主版本自己的 id)", async () => {
    const question: BankQuestionOut = {
      ...baseQuestion(),
      merge: { groupId: "g-1", mainQuestionId: "q-main", isMain: true, pinned: false, answersDisagree: false },
    };
    const value = props({ question });
    await render(value);
    const optOutMain = mounted.container.querySelector<HTMLButtonElement>('[data-source-optout="q-main"]')!;

    await click(optOutMain);
    expect(OPT_OUT_CONFIRM_TITLE).toBe("拆开合并卡片");
    expect(dialogByTitle(OPT_OUT_CONFIRM_TITLE).textContent).toContain(
      "把这道题从题库的合并卡片里拆出来？它会单独成卡，以后也不再自动合并（不能撤销）。",
    );
    expect(dialogByTitle(OPT_OUT_CONFIRM_TITLE).textContent).toContain(OPT_OUT_CONFIRM_MESSAGE);
    await cancelIn(OPT_OUT_CONFIRM_TITLE);
    expect(value.onOptOut).not.toHaveBeenCalled();

    await click(optOutMain);
    await confirmIn(OPT_OUT_CONFIRM_TITLE);
    expect(value.onOptOut).toHaveBeenCalledWith("q-main");
  });

  it("不在合并组里（merge = null）：主版本这一行没有「拆开」按钮", async () => {
    await render(props());
    expect(mounted.container.querySelector('[data-source-optout="q-main"]')).toBeNull();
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
    const details = mounted.container.querySelector(".question-details")!;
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
    const options = Array.from(mounted.container.querySelectorAll(".bank-options > span"));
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
    expect(mounted.container.querySelector(".variation-note")!.textContent).toContain("基于原题生成");
  });

  it("材料折叠：有 material 时题干上方出现「阅读材料」，「选中整组」回调带 memberQuestionIds", async () => {
    const question: BankQuestionOut = {
      ...baseQuestion(),
      material: { id: "m-1", content: "材料正文", assets: [], memberQuestionIds: ["q-main", "q-2", "q-3"] },
    };
    const value = props({ question });
    await render(value);
    const details = mounted.container.querySelector<HTMLDetailsElement>("[data-question-material]")!;
    expect(details.querySelector("summary")!.textContent).toBe("阅读材料");
    // 题干上方：material 节点在 DOM 中位于 .question-stem 之前。
    const stem = mounted.container.querySelector(".question-stem")!;
    expect(details.compareDocumentPosition(stem) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 「选中整组」不嵌在 <details> 里——原生折叠收起时不会跟着被隐藏。
    expect(details.querySelector("[data-select-group]")).toBeNull();

    await click(buttonByText(mounted.container, "选中整组"));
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
      const button = buttonByText(mounted.container, "生成变式")!;
      expect(button.disabled).toBe(true);
      expect(button.title).toBe(title);
    });
  }

  it("answer_missing 时额外给「去补录答案」链接，指向 /?answerImport={documentId}", async () => {
    await render(props({ question: { ...baseQuestion(), variationBlockedReason: "answer_missing" } }));
    const link = Array.from(mounted.container.querySelectorAll("a")).find((a) => a.textContent === "去补录答案")!;
    expect(link.getAttribute("href")).toBe("/?answerImport=doc-1");
  });

  it("其余三种置灰原因不显示补录链接", async () => {
    await render(props({ question: { ...baseQuestion(), variationBlockedReason: "is_variation" } }));
    expect(
      Array.from(mounted.container.querySelectorAll("a")).find((a) => a.textContent === "去补录答案"),
    ).toBeUndefined();
  });

  it("variationBlockedReason = null 时按钮可用、没有 title", async () => {
    const value = props();
    await render(value);
    const button = buttonByText(mounted.container, "生成变式")!;
    expect(button.disabled).toBe(false);
    expect(button.title).toBe("");
    await click(button);
    expect(value.onGenerateVariation).toHaveBeenCalledTimes(1);
  });
});

describe("QuestionCard 编辑", () => {
  it("origin = original 且未移除原卷 → 有「编辑」，点击调用 onEdit(卡片 id)", async () => {
    const value = props();
    await render(value);
    const button = mounted.container.querySelector<HTMLButtonElement>(".edit-action")!;
    expect(button.tagName).toBe("BUTTON");
    expect(button.textContent).toContain("编辑");
    await click(button);
    expect(value.onEdit).toHaveBeenCalledWith("q-main");
  });

  it("origin = generated（变式题）也有「编辑」（09c §7.6：所有题都能就地编辑）", async () => {
    const value = props({ question: { ...baseQuestion(), document: { ...baseQuestion().document, origin: "generated" } } });
    await render(value);
    await click(mounted.container.querySelector(".edit-action"));
    expect(value.onEdit).toHaveBeenCalledWith("q-main");
  });

  it("原卷已移除的题也有「编辑」", async () => {
    const value = props({ question: { ...baseQuestion(), document: { ...baseQuestion().document, sourceRemoved: true } } });
    await render(value);
    await click(mounted.container.querySelector(".edit-action"));
    expect(value.onEdit).toHaveBeenCalledWith("q-main");
  });
});

describe("QuestionCard 选择与展开", () => {
  it("选择框点击回调、展开态切换题干展开样式", async () => {
    const value = props();
    await render(value);
    await click(mounted.container.querySelector(".question-check"));
    expect(value.onToggleSelect).toHaveBeenCalledTimes(1);

    await click(mounted.container.querySelector(".question-stem"));
    expect(value.onToggleExpand).toHaveBeenCalledTimes(1);
  });

  it("selected = true 时题卡带 selected 类、勾选框 aria-checked=true，aria-label 原样", async () => {
    await render(props({ selected: true }));
    const card = mounted.container.querySelector(".question-card")!;
    expect(card.className).toContain("selected");
    const check = mounted.container.querySelector(".question-check")!;
    expect(check.getAttribute("role")).toBe("checkbox");
    expect(check.getAttribute("aria-checked")).toBe("true");
    expect(check.getAttribute("aria-label")).toBe("取消选择第 5 题");
  });
});

describe("QuestionCard 范围徽标与只读（14 D4）", () => {
  it("私人题不标；校本 →「校本」、公共 →「公共」类别色徽标（不是红色 attention）", async () => {
    await render(props());
    expect(mounted.container.querySelector("[data-origin-badge]")).toBeNull();

    await render(props({ question: { ...baseQuestion(), visibility: "school" } }));
    const school = mounted.container.querySelector("[data-origin-badge]")!;
    expect(school.getAttribute("data-origin-badge")).toBe("school");
    expect(school.textContent).toBe("校本");
    expect(school.className).toContain("k-teal");

    await render(props({ question: { ...baseQuestion(), visibility: "public" } }));
    const pub = mounted.container.querySelector("[data-origin-badge]")!;
    expect(pub.textContent).toBe("公共");
    expect(pub.className).toContain("k-sky");
    expect(pub.className).not.toContain("attention");
  });

  it("公共题只读：没有「编辑」，生成变式置灰；仍可勾选、展开", async () => {
    const value = props({ question: { ...baseQuestion(), visibility: "public" } });
    await render(value);
    expect(mounted.container.querySelector(".edit-action")).toBeNull();
    const variation = [...mounted.container.querySelectorAll<HTMLButtonElement>(".row-action")].find((b) => b.textContent?.includes("生成变式"))!;
    expect(variation.disabled).toBe(true);
    await click(mounted.container.querySelector(".question-check"));
    expect(value.onToggleSelect).toHaveBeenCalledTimes(1);
  });

  it("公共题的来源行没有「拆开」「设为主版本」", async () => {
    const src = (id: string) => ({
      documentId: `d-${id}`, documentName: "公共题库 · 数学", hasAnswer: true, number: "1", questionId: id,
      sectionLabel: "", sourceRemoved: false, origin: "original" as const, generatedFrom: null, uploadedAt: UPLOADED_AT,
    });
    const question: BankQuestionOut = {
      ...baseQuestion(),
      visibility: "public",
      sources: [src("q-main"), src("q-2")],
      merge: { mainQuestionId: "q-main", answersDisagree: false, groupId: "g" } as BankQuestionOut["merge"],
    };
    await render(props({ question, expanded: true }));
    expect(mounted.container.querySelector("[data-source-optout]")).toBeNull();
    expect(mounted.container.querySelector("[data-source-set-main]")).toBeNull();
  });

  it("私人题有「共享到校本库」（传了 onShare 才有），点击回调本题 id；pending 禁用", async () => {
    const onShare = vi.fn();
    await render(props({ onShare }));
    const button = mounted.container.querySelector<HTMLButtonElement>("[data-share-action]")!;
    await click(button);
    expect(onShare).toHaveBeenCalledWith("q-main");
    expect(mounted.container.querySelector("[data-unshare-action]")).toBeNull();

    await render(props({ onShare, sharePending: true }));
    expect(mounted.container.querySelector<HTMLButtonElement>("[data-share-action]")!.disabled).toBe(true);
    await render(props());
    expect(mounted.container.querySelector("[data-share-action]")).toBeNull();
  });

  it("校本题：传了 onUnshare 才有「取消共享」；没有「共享到校本库」", async () => {
    const onUnshare = vi.fn();
    const question: BankQuestionOut = { ...baseQuestion(), visibility: "school" };
    await render(props({ question, onUnshare, onShare: vi.fn() }));
    expect(mounted.container.querySelector("[data-share-action]")).toBeNull();
    await click(mounted.container.querySelector("[data-unshare-action]"));
    expect(onUnshare).toHaveBeenCalledWith("q-main");
    await render(props({ question }));
    expect(mounted.container.querySelector("[data-unshare-action]")).toBeNull();
  });
});
