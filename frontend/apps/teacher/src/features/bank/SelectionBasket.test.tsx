// @vitest-environment happy-dom
/**
 * 选题篮（`SelectionBasket`，docs/rebuild/11 Task 15 brief）的展示契约：
 *
 * 1. 空选择时什么都不渲染；有选择时由页面的 `open` 决定是否展开（09c：触发按钮挪进浮动操作条 `SelectionBar`）；
 * 2. 面板内按选入顺序列出题目（类型/原题号/题干/来源文档名；变式题不写原题号与合成文档名，改写出处），上移/下移在边界处禁用，
 *    点击时把 `(index, offset)` 原样交给 `onMove`（调用方用 `moveOrderedItem` 应用）；
 * 3. 「移除」「取消选择」直接调用对应回调；
 * 4. 「永久删除」先确认（09c：应用内确认框「永久删除已选题目」，与 `SelectionBar` 共用同一份确认文案，
 *    含合并卡片的 M/K 那一句），取消则不调用 `onDelete`；
 * 5. 「去组卷」链接的 `ids` 按当前顺序逗号拼接。
 *
 * 09c：面板是 `Sheet`，挂在 `document.body`（`$body(".question-basket")`）；遮罩是 `.ui-sheet-scrim`；
 * `window.confirm` 桩 → `confirmIn / cancelIn`；关闭后的「不存在」断言前 `flushMotion()`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";

import { $body, cancelIn, confirmIn, createUiMount, dialogByTitle, flushMotion, type UiMounted } from "@jianti/ui/test-utils";

import { click } from "../settings/shared/domTestUtils";
import { SelectionBasket, type SelectionBasketProps } from "./SelectionBasket";
import { DELETE_CONFIRM_TITLE } from "./SelectionBar";
import { makeQuestion } from "./bankFixtures";

let mounted: UiMounted;

beforeEach(() => {
  mounted = createUiMount();
});

afterEach(async () => {
  await mounted.unmount();
  vi.restoreAllMocks();
});

function handlers() {
  return { onMove: vi.fn(), onRemove: vi.fn(), onClear: vi.fn(), onDelete: vi.fn(), onClose: vi.fn() };
}

async function render(props: Omit<SelectionBasketProps, "open"> & { open?: boolean }): Promise<void> {
  await mounted.render(
    <MemoryRouter>
      <SelectionBasket open {...props} />
    </MemoryRouter>,
  );
}

function drawer(): HTMLElement | null {
  return $body(".question-basket");
}

describe("SelectionBasket", () => {
  it("没有已选题目时什么都不渲染（即使 open）", async () => {
    await render({ items: [], ...handlers() });
    expect(mounted.container.innerHTML).toBe("");
    expect(drawer()).toBeNull();
  });

  it("open=false 时不显示；open=true 时面板滑出，标题「选题篮」与「共 N 道」", async () => {
    const items = [makeQuestion({ id: "q-1" }), makeQuestion({ id: "q-2" })];
    const props = { items, ...handlers() };
    await render({ ...props, open: false });
    expect(drawer()).toBeNull();

    await render({ ...props, open: true });
    expect(drawer()).not.toBeNull();
    expect(drawer()!.getAttribute("aria-label")).toBe("已选题目");
    expect(drawer()!.textContent).toContain("选题篮");
    expect(drawer()!.textContent).toContain("共 2 道，使用箭头调整组卷顺序");
  });

  it("面板按顺序列出题目：类型、原题号、题干、来源文档名", async () => {
    const items = [
      makeQuestion({ id: "q-1", type: "single", number: "3", stem: "第一题题干", document: { ...makeQuestion().document, documentName: "2021答案.pdf" } }),
      makeQuestion({ id: "q-2", type: "fill", number: "7", stem: "第二题题干", document: { ...makeQuestion().document, documentName: "2022试卷.pdf" } }),
    ];
    await render({ items, ...handlers() });

    const rows = Array.from(drawer()!.querySelectorAll("ol > li"));
    expect(rows).toHaveLength(2);
    expect(rows[0]!.querySelector(".q-no")!.textContent).toBe("1");
    expect(rows[0]!.textContent).toContain("单选题");
    expect(rows[0]!.textContent).toContain("原题号 3");
    expect(rows[0]!.textContent).toContain("第一题题干");
    expect(rows[0]!.textContent).toContain("2021答案.pdf");
    expect(rows[1]!.textContent).toContain("填空题");
    expect(rows[1]!.textContent).toContain("原题号 7");
  });

  it("变式题：不写「原题号」（合成文档里的序号）与合成文档名，出处写成「变式 · 源自《…》第 N 题」，不出现「AI」", async () => {
    const variation = makeQuestion({
      id: "q-v",
      number: "1",
      stem: "变式题干",
      isVariation: true,
      document: { ...makeQuestion().document, documentName: "AI 变式 · 2021答案.pdf", origin: "generated", sourceRemoved: true },
      sources: [
        {
          questionId: "q-v",
          documentId: "doc-generated",
          documentName: "AI 变式 · 2021答案.pdf",
          sectionLabel: "AI 变式",
          number: "1",
          uploadedAt: "2026-09-27T15:48:00Z",
          sourceRemoved: true,
          origin: "generated",
          generatedFrom: { documentName: "2021答案.pdf", sectionLabel: "数学部分", number: "11" },
          hasAnswer: true,
        },
      ],
    });
    await render({ items: [variation], ...handlers() });

    const row = drawer()!.querySelector("ol > li")!;
    expect(row.textContent).toContain("单选题");
    expect(row.textContent).toContain("变式题干");
    expect(row.textContent).not.toContain("原题号");
    expect(row.textContent).not.toContain("2021答案.pdf");
    expect(row.querySelector("small")!.textContent).toBe("变式 · 源自《2021答案》第 11 题");
    expect(row.textContent).not.toMatch(/AI/i);
  });

  it("边界处的上移/下移禁用；点击把 (index, offset) 交给 onMove", async () => {
    const items = [makeQuestion({ id: "q-1" }), makeQuestion({ id: "q-2" }), makeQuestion({ id: "q-3" })];
    const props = { items, ...handlers() };
    await render(props);

    const rows = Array.from(drawer()!.querySelectorAll("ol > li"));
    const upOf = (row: Element) => row.querySelector<HTMLButtonElement>('button[aria-label^="上移"]')!;
    const downOf = (row: Element) => row.querySelector<HTMLButtonElement>('button[aria-label^="下移"]')!;

    expect(upOf(rows[0]!).disabled).toBe(true);
    expect(downOf(rows[2]!).disabled).toBe(true);
    expect(upOf(rows[1]!).disabled).toBe(false);
    expect(downOf(rows[1]!).disabled).toBe(false);

    await click(downOf(rows[1]!));
    expect(props.onMove).toHaveBeenCalledWith(1, 1);
    await click(upOf(rows[1]!));
    expect(props.onMove).toHaveBeenCalledWith(1, -1);
  });

  it("「移除」调用 onRemove(id)；「取消选择」调用 onClear()", async () => {
    const items = [makeQuestion({ id: "q-1" }), makeQuestion({ id: "q-2" })];
    const props = { items, ...handlers() };
    await render(props);

    const rows = Array.from(drawer()!.querySelectorAll("ol > li"));
    await click(rows[0]!.querySelector('button[aria-label^="移除"]'));
    expect(props.onRemove).toHaveBeenCalledWith("q-1");

    await click(drawer()!.querySelector(".basket-clear"));
    expect(props.onClear).toHaveBeenCalledOnce();
  });

  it("「永久删除」先确认；取消则不调用 onDelete，确认则调用", async () => {
    const items = [makeQuestion({ id: "q-1" })];
    const props = { items, ...handlers() };
    await render(props);
    await click(drawer()!.querySelector(".permanent-delete"));

    expect(dialogByTitle(DELETE_CONFIRM_TITLE).textContent).toContain("确定永久删除已选的 1 道题吗？");
    await cancelIn(DELETE_CONFIRM_TITLE);
    expect(props.onDelete).not.toHaveBeenCalled();

    await click(drawer()!.querySelector(".permanent-delete"));
    await confirmIn(DELETE_CONFIRM_TITLE);
    expect(props.onDelete).toHaveBeenCalledOnce();
  });

  it("含合并卡片（sources.length > 1）时确认文案里带 M / K", async () => {
    const items = [
      makeQuestion({ id: "q-1", sources: [{ documentId: "d-1", documentName: "a", hasAnswer: true, number: "1", questionId: "q-1", sectionLabel: "", sourceRemoved: false, origin: "original", generatedFrom: null, uploadedAt: "2026-01-01T00:00:00Z" }, { documentId: "d-2", documentName: "b", hasAnswer: true, number: "1", questionId: "q-1b", sectionLabel: "", sourceRemoved: false, origin: "original", generatedFrom: null, uploadedAt: "2026-01-01T00:00:00Z" }] }),
      makeQuestion({ id: "q-2", sources: [] }),
    ];
    await render({ items, ...handlers() });
    await click(drawer()!.querySelector(".permanent-delete"));

    const text = dialogByTitle(DELETE_CONFIRM_TITLE).textContent ?? "";
    expect(text).toContain("确定永久删除已选的 2 道题吗？其中 1 道在题库里合并了多份来源，会一并删除，共 2 份。");
    expect(text).toContain("此操作无法撤销；原试卷仍会保留。");
    await cancelIn(DELETE_CONFIRM_TITLE);
  });

  it("去组卷链接按当前顺序把 id 逗号拼接", async () => {
    const items = [makeQuestion({ id: "q-1" }), makeQuestion({ id: "q-2" }), makeQuestion({ id: "q-3" })];
    await render({ items, ...handlers() });

    const link = drawer()!.querySelector<HTMLAnchorElement>("a.btn-primary")!;
    expect(link.getAttribute("href")).toBe("/papers/new?ids=q-1,q-2,q-3");
  });

  it("点关闭按钮或遮罩调用 onClose；页面把 open 置 false 后面板退场", async () => {
    const items = [makeQuestion({ id: "q-1" })];
    const props = { items, ...handlers() };
    await render(props);
    expect(drawer()).not.toBeNull();

    await click(drawer()!.querySelector('button[aria-label="收起选题篮"]'));
    expect(props.onClose).toHaveBeenCalledTimes(1);
    await click($body(".ui-sheet-scrim"));
    expect(props.onClose).toHaveBeenCalledTimes(2);

    await render({ ...props, open: false });
    await flushMotion();
    expect(drawer()).toBeNull();
  });
});
