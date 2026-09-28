// @vitest-environment happy-dom
/**
 * 右栏合并提示（`MergeNotice`，docs/rebuild/10f §六）的展示契约：
 *
 * 1. 三种状态的文案与 §六 逐字一致（`mergeTarget` / `merge` / `mergeOptOut`），都不是时不渲染；
 * 2. 按钮：`mergeTarget` 只有「不是同一道题」；`merge` 非主版本有「设为主版本」、都有「拆开」——各自回调对得上，忙碌时禁用；
 * 3. 来源是站内链接（`/documents/{id}/review?question={qid}`），`confirmLeave`（09c 起异步）解析为 false 时不跳。
 *
 * 时间断言与运行机器的时区无关：上传时间由本地时间反推 UTC 串（同 `@jianti/domain` 的测试）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";

import { MergeNotice, type MergeNoticeProps } from "./MergeNotice";
import type { ReviewQuestionSource } from "./reviewMachine";

/** 本地 2026-09-27 10:49 / 11:57 对应的 UTC ISO 串。 */
const LOCAL_1049 = new Date(2026, 8, 27, 10, 49).toISOString();
const LOCAL_1157 = new Date(2026, 8, 27, 11, 57).toISOString();

function source(over: Partial<ReviewQuestionSource> & { questionId: string }): ReviewQuestionSource {
  return {
    documentId: "doc-old",
    documentName: "2021答案.pdf",
    sectionLabel: "数学部分",
    number: "11",
    uploadedAt: LOCAL_1049,
    sourceRemoved: false,
    origin: "original",
    generatedFrom: null,
    hasAnswer: true,
    ...over,
  };
}

const SELF = source({ questionId: "q-11", documentId: "doc-1", uploadedAt: LOCAL_1157 });
const MAIN = source({ questionId: "q-old", documentId: "doc-old" });
const THIRD = source({ questionId: "q-third", documentId: "doc-third", documentName: "2021试卷.PDF", sectionLabel: "" });

type NoticeQuestion = MergeNoticeProps["question"];

function plain(over: Partial<NoticeQuestion> = {}): NoticeQuestion {
  return { id: "q-11", sources: [SELF], merge: null, mergeTarget: null, mergeOptOut: false, ...over };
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
});

/** 把当前路由位置写进 DOM，好断言「点了来源到底跳没跳、跳到哪」。 */
function LocationProbe(): ReactElement {
  const location = useLocation();
  return createElement("output", { "data-location": `${location.pathname}${location.search}` });
}

function props(question: NoticeQuestion, over: Partial<MergeNoticeProps> = {}): MergeNoticeProps {
  return { question, onOptOut: vi.fn(), onSetMain: vi.fn(), ...over };
}

async function render(value: MergeNoticeProps): Promise<void> {
  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: ["/documents/doc-1/review"] },
        createElement(MergeNotice, value),
        createElement(LocationProbe),
      ),
    );
  });
}

function location(): string {
  return container.querySelector<HTMLElement>("[data-location]")!.dataset.location ?? "";
}

async function click(element: Element): Promise<void> {
  await act(async () => {
    (element as HTMLElement).click();
  });
}

describe("MergeNotice", () => {
  it("不会合并、不在组里、也没标过：什么都不渲染", async () => {
    await render(props(plain()));
    expect(container.querySelector("[data-merge-notice]")).toBeNull();
  });

  it("mergeTarget：§六 的原句 + 来源链接（打开那份原卷并定位到那道题）+「不是同一道题」", async () => {
    const value = props(
      plain({ mergeTarget: { questionId: "q-old", source: MAIN, hasAnswer: true, displayAfterMerge: "existing" } }),
    );
    await render(value);
    const notice = container.querySelector<HTMLElement>('[data-merge-notice="target"]')!;
    expect(notice.querySelector(".merge-notice-line")!.textContent).toBe(
      "题库里已有同一道题（《2021答案》· 数学部分 · 第 11 题，9月27日 10:49 上传），入库后合并显示",
    );
    const link = notice.querySelector<HTMLAnchorElement>('a[data-merge-source="q-old"]')!;
    expect(link.textContent).toBe("《2021答案》· 数学部分 · 第 11 题");
    expect(link.getAttribute("href")).toBe("/documents/doc-old/review?question=q-old");
    expect(notice.querySelector("[data-merge-set-main]")).toBeNull();
    expect(notice.querySelector("[data-merge-split]")).toBeNull();

    await click(notice.querySelector("[data-merge-opt-out]")!);
    expect(value.onOptOut).toHaveBeenCalledTimes(1);
    expect(value.onSetMain).not.toHaveBeenCalled();
  });

  it("mergeTarget + displayAfterMerge = this：句末加「，并改为显示这一份」；原卷已移除写在时间后", async () => {
    await render(
      props(
        plain({
          mergeTarget: {
            questionId: "q-old",
            source: { ...MAIN, sourceRemoved: true },
            hasAnswer: false,
            displayAfterMerge: "this",
          },
        }),
      ),
    );
    expect(container.querySelector(".merge-notice-line")!.textContent).toBe(
      "题库里已有同一道题（《2021答案》· 数学部分 · 第 11 题，9月27日 10:49 上传 · 原卷已移除），入库后合并显示，并改为显示这一份",
    );
  });

  it("merge（非主版本）：「已在题库合并显示，另见：」列出其他来源（主版本标出来），有「设为主版本」与「拆开」", async () => {
    const value = props(
      plain({
        sources: [MAIN, SELF, THIRD],
        merge: { groupId: "g-1", mainQuestionId: "q-old", isMain: false, pinned: false, answersDisagree: false },
      }),
    );
    await render(value);
    const notice = container.querySelector<HTMLElement>('[data-merge-notice="merged"]')!;
    expect(notice.querySelector(".merge-notice-line")!.textContent).toBe("已在题库合并显示，另见：");
    // 自己不在「另见」里；顺序照服务端（主版本在前）。
    const rows = Array.from(notice.querySelectorAll(".merge-notice-sources li"));
    expect(rows.map((row) => row.querySelector("a")!.textContent)).toEqual([
      "2021答案 · 数学部分 · 第 11 题",
      "2021试卷 · 第 11 题",
    ]);
    expect(rows[0]!.querySelector("small")!.textContent).toBe("9月27日 10:49 上传");
    expect(rows[0]!.querySelector(".merge-notice-main")!.textContent).toBe("主版本");
    expect(rows[1]!.querySelector(".merge-notice-main")).toBeNull();
    expect(rows[1]!.querySelector("a")!.getAttribute("href")).toBe("/documents/doc-third/review?question=q-third");
    expect(notice.querySelector("[data-merge-answers-disagree]")).toBeNull();
    expect(notice.querySelector("[data-merge-is-main]")).toBeNull();

    await click(notice.querySelector("[data-merge-set-main]")!);
    expect(value.onSetMain).toHaveBeenCalledTimes(1);
    await click(notice.querySelector("[data-merge-split]")!);
    expect(value.onOptOut).toHaveBeenCalledTimes(1);
  });

  it("merge（主版本）：没有「设为主版本」，只有「拆开」；各来源答案不一致时标出来", async () => {
    await render(
      props(
        plain({
          sources: [SELF, MAIN],
          merge: { groupId: "g-1", mainQuestionId: "q-11", isMain: true, pinned: true, answersDisagree: true },
        }),
      ),
    );
    const notice = container.querySelector<HTMLElement>('[data-merge-notice="merged"]')!;
    expect(notice.querySelector("[data-merge-set-main]")).toBeNull();
    expect(notice.querySelector("[data-merge-is-main]")!.textContent).toBe("本题是主版本");
    expect(notice.querySelector("[data-merge-split]")).not.toBeNull();
    expect(notice.querySelector("[data-merge-answers-disagree]")!.textContent).toBe("各来源答案不一致");
    expect(notice.querySelectorAll(".merge-notice-sources li")).toHaveLength(1);
  });

  it("mergeOptOut：「已标为不是同一道题，不会自动合并」，没有按钮", async () => {
    await render(props(plain({ mergeOptOut: true })));
    const notice = container.querySelector<HTMLElement>('[data-merge-notice="opt-out"]')!;
    expect(notice.textContent).toBe("已标为不是同一道题，不会自动合并");
    expect(container.querySelector("button")).toBeNull();
  });

  it("忙碌时按钮一律禁用", async () => {
    await render(
      props(
        plain({
          sources: [MAIN, SELF],
          merge: { groupId: "g-1", mainQuestionId: "q-old", isMain: false, pinned: false, answersDisagree: false },
        }),
        { busy: true },
      ),
    );
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons).toHaveLength(2);
    expect(buttons.every((button) => button.disabled)).toBe(true);
  });

  it("点来源：站内跳到那份原卷的这道题；confirmLeave 返回 false 时留在原地", async () => {
    const confirmLeave = vi.fn(async () => false);
    const question = plain({
      mergeTarget: { questionId: "q-old", source: MAIN, hasAnswer: true, displayAfterMerge: "existing" },
    });
    await render(props(question, { confirmLeave }));
    await click(container.querySelector('a[data-merge-source="q-old"]')!);
    expect(confirmLeave).toHaveBeenCalledTimes(1);
    expect(location()).toBe("/documents/doc-1/review");

    // 带修饰键（新标签页打开）不离开这一页：不问、也不在站内跳。
    const link = container.querySelector<HTMLAnchorElement>('a[data-merge-source="q-old"]')!;
    link.addEventListener("click", (event) => event.preventDefault(), { once: true });
    await act(async () => {
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true, button: 0 }));
    });
    expect(confirmLeave).toHaveBeenCalledTimes(1);
    expect(location()).toBe("/documents/doc-1/review");

    confirmLeave.mockResolvedValue(true);
    await click(container.querySelector('a[data-merge-source="q-old"]')!);
    expect(location()).toBe("/documents/doc-old/review?question=q-old");
  });
});
