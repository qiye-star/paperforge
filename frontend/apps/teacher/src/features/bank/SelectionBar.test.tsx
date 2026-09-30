// @vitest-environment happy-dom
/**
 * 浮动操作条（`SelectionBar`，原 `BulkActions` 命令条，docs/rebuild/11 Task 15 brief、09c §7.8）的展示契约：
 *
 * 1. 无选择时浮动条不出现；有选择时「已选 N 道 · 查看、排序」（打开选题篮）；
 * 2. 「移动 N 题到」的选项是「未分类」+ 每个文件夹的完整路径（`folderTrail`：防环、封顶 8 层）；
 * 3. 删除前确认（应用内确认框「永久删除已选题目」），文案含合并卡片的 M/K 那一句（`sources.length > 1`）；
 * 4. `pending` 时移动/删除一律禁用；`error` 按 prop 原样展示（文案由调用方翻译，这里不做分支）；
 * 5. 计数（选中数量、文件夹路径）全部来自 props，组件自己不做任何本地加减。
 *
 * 用例迁移（09c）：「新建文件夹始终可点」搬到 `FolderTree.test.tsx`（「我的文件夹」标题行的 ＋）；
 * 「列表 / 平铺切换」搬到 `BankPage.test.tsx`（页头的 `SegmentedControl`）；原生下拉 → `findSelect` / `readOptions` /
 * `pickOption`；`window.confirm` 桩 → `confirmIn` / `cancelIn`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";

import {
  cancelIn,
  confirmIn,
  createUiMount,
  dialogByTitle,
  findSelect,
  flushMotion,
  pickOption,
  queryDialog,
  readOptions,
  type UiMounted,
} from "@jianti/ui/test-utils";

import { click } from "../settings/shared/domTestUtils";
import {
  DELETE_CONFIRM_TITLE,
  SelectionBar,
  buildDeleteConfirmMessage,
  selectionCapabilities,
  type QuestionFolderOut,
  type SelectionBarProps,
} from "./SelectionBar";
import { makeFolder, makeQuestion } from "./bankFixtures";

let mounted: UiMounted;

beforeEach(() => {
  mounted = createUiMount();
});

afterEach(async () => {
  await mounted.unmount();
  vi.restoreAllMocks();
});

function baseProps(over: Partial<SelectionBarProps> = {}): SelectionBarProps {
  return {
    folders: [],
    selected: [],
    pending: false,
    error: null,
    basketOpen: false,
    onOpenBasket: vi.fn(),
    onMove: vi.fn(),
    onDelete: vi.fn(),
    onClear: vi.fn(),
    ...over,
  };
}

async function render(props: SelectionBarProps): Promise<void> {
  await mounted.render(
    <MemoryRouter>
      <SelectionBar {...props} />
    </MemoryRouter>,
  );
}

function toolbar(): HTMLElement | null {
  return mounted.container.querySelector('[role="toolbar"]');
}

function deleteButton(): HTMLButtonElement | null {
  return mounted.container.querySelector(".bank-delete-selected");
}

describe("SelectionBar", () => {
  it("无选择时浮动条（移动下拉与删除按钮）不出现", async () => {
    await render(baseProps({ selected: [] }));
    await flushMotion();
    expect(toolbar()).toBeNull();
    expect(mounted.container.querySelector(".move-selected")).toBeNull();
    expect(deleteButton()).toBeNull();
  });

  it("有选择时显示「移动 N 题到」，选项含未分类与每个文件夹的完整路径", async () => {
    const grandparent = makeFolder({ id: "f-a", name: "A", parentId: null });
    const parent = makeFolder({ id: "f-b", name: "B", parentId: "f-a" });
    const child = makeFolder({ id: "f-c", name: "C", parentId: "f-b" });
    const props = baseProps({ selected: [makeQuestion({ id: "q-1" }), makeQuestion({ id: "q-2" })], folders: [grandparent, parent, child] });
    await render(props);

    expect(toolbar()!.getAttribute("aria-label")).toBe("已选题目操作");
    const select = findSelect("移动 2 题到");
    expect(select.closest(".move-selected")).not.toBeNull();
    expect(select.textContent).toContain("移动到…");
    expect(await readOptions("移动 2 题到")).toEqual(["未分类", "A", "A / B", "A / B / C"]);
  });

  it("防环 + 封顶 8 层：环状文件夹数据不会死循环，路径最多 8 段", async () => {
    // f-0 → f-1 → … → f-9 → f-0（环），另加一条 10 层的正常链条验证封顶。
    const cyclic: QuestionFolderOut[] = Array.from({ length: 10 }, (_, i) =>
      makeFolder({ id: `f-${i}`, name: `N${i}`, parentId: `f-${(i + 9) % 10}` }),
    );
    const chain: QuestionFolderOut[] = Array.from({ length: 10 }, (_, i) =>
      makeFolder({ id: `c-${i}`, name: `L${i}`, parentId: i === 0 ? null : `c-${i - 1}` }),
    );
    await render(baseProps({ selected: [makeQuestion()], folders: [...cyclic, ...chain] }));

    const labels = await readOptions("移动 1 题到");
    // 选项顺序 = 「未分类」+ folders 顺序：f-5 在第 1 + 5 位，c-9 在最后。
    expect(labels[6]!.split(" / ")).toHaveLength(8);
    expect(labels[labels.length - 1]).toBe("L2 / L3 / L4 / L5 / L6 / L7 / L8 / L9");
  });

  it("选未分类调用 onMove(null)；选文件夹调用 onMove(folderId)，选完下拉回到占位项", async () => {
    const folder = makeFolder({ id: "f-1", name: "常用" });
    const props = baseProps({ selected: [makeQuestion(), makeQuestion({ id: "q-2" })], folders: [folder] });
    await render(props);

    await pickOption("移动 2 题到", "未分类");
    expect(props.onMove).toHaveBeenCalledWith(null);

    await pickOption("移动 2 题到", "常用");
    expect(props.onMove).toHaveBeenCalledWith("f-1");
    expect(props.onMove).toHaveBeenCalledTimes(2);
    expect(findSelect("移动 2 题到").querySelector(".ui-select-value")!.textContent).toBe("移动到…");
  });

  it("删除前确认；取消不调用 onDelete，确认调用", async () => {
    const props = baseProps({ selected: [makeQuestion({ id: "q-1" }), makeQuestion({ id: "q-2" })] });
    await render(props);

    await click(deleteButton());
    expect(dialogByTitle(DELETE_CONFIRM_TITLE).textContent).toContain("确定永久删除已选的 2 道题吗？");
    expect(dialogByTitle(DELETE_CONFIRM_TITLE).textContent).toContain("此操作无法撤销；原试卷仍会保留。");
    await cancelIn(DELETE_CONFIRM_TITLE);
    expect(props.onDelete).not.toHaveBeenCalled();

    await click(deleteButton());
    await confirmIn(DELETE_CONFIRM_TITLE);
    expect(props.onDelete).toHaveBeenCalledOnce();
  });

  it("pending 时移动下拉与删除按钮禁用，且点删除不会弹确认", async () => {
    const props = baseProps({ selected: [makeQuestion()], folders: [makeFolder()], pending: true });
    await render(props);

    expect(findSelect("移动 1 题到").disabled).toBe(true);
    expect(deleteButton()!.disabled).toBe(true);

    await click(deleteButton());
    await flushMotion();
    expect(queryDialog(DELETE_CONFIRM_TITLE)).toBeNull();
    expect(props.onDelete).not.toHaveBeenCalled();
  });

  it("error 有值时展示；为 null/undefined 时不展示", async () => {
    await render(baseProps({ error: "有题目已被组卷或作业引用，不能删除" }));
    expect(mounted.container.querySelector('[role="alert"]')!.textContent).toBe("有题目已被组卷或作业引用，不能删除");
    expect(mounted.container.querySelector("[data-bulk-actions-error]")).not.toBeNull();

    await render(baseProps({ error: null }));
    expect(mounted.container.querySelector('[role="alert"]')).toBeNull();
  });

  it("计数全部来自 props：「已选 N 道」随 selected.length；「查看、排序」打开选题篮、× 取消选择", async () => {
    const props = baseProps({ selected: [makeQuestion({ id: "q-1" }), makeQuestion({ id: "q-2" }), makeQuestion({ id: "q-3" })] });
    await render(props);
    const trigger = mounted.container.querySelector<HTMLButtonElement>(".question-basket-trigger")!;
    expect(trigger.textContent).toContain("已选 3 道");
    expect(trigger.textContent).toContain("查看、排序");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    await click(trigger);
    expect(props.onOpenBasket).toHaveBeenCalledOnce();

    await render({ ...props, selected: [makeQuestion({ id: "q-1" })], basketOpen: true });
    expect(mounted.container.querySelector(".question-basket-trigger")!.textContent).toContain("已选 1 道");
    expect(mounted.container.querySelector(".question-basket-trigger")!.getAttribute("aria-expanded")).toBe("true");

    await click(mounted.container.querySelector('button[aria-label="取消选择"]'));
    expect(props.onClear).toHaveBeenCalledOnce();
  });

  it("「去组卷」按选入顺序带上 ids", async () => {
    await render(baseProps({ selected: [makeQuestion({ id: "q-2" }), makeQuestion({ id: "q-1" })] }));
    const link = mounted.container.querySelector<HTMLAnchorElement>("a.btn-primary")!;
    expect(link.textContent).toContain("去组卷");
    expect(link.getAttribute("href")).toBe("/papers/new?ids=q-2,q-1");
  });
});

describe("buildDeleteConfirmMessage", () => {
  it("没有合并卡片时只有基础两句", () => {
    expect(buildDeleteConfirmMessage([makeQuestion(), makeQuestion()])).toBe(
      "确定永久删除已选的 2 道题吗？\n\n此操作无法撤销；原试卷仍会保留。",
    );
  });

  it("含合并卡片：M = 合并卡片数，K = 这些卡片 sources.length 之和", () => {
    const src = (id: string) => ({
      documentId: `d-${id}`,
      documentName: "doc",
      hasAnswer: true,
      number: "1",
      questionId: id,
      sectionLabel: "",
      sourceRemoved: false,
      origin: "original" as const,
      generatedFrom: null,
      uploadedAt: "2026-01-01T00:00:00Z",
    });
    const selected = [
      makeQuestion({ id: "q-1", sources: [src("a"), src("b")] }), // 合并：2 份
      makeQuestion({ id: "q-2", sources: [src("c"), src("d"), src("e")] }), // 合并：3 份
      makeQuestion({ id: "q-3", sources: [src("f")] }), // 单来源，不算合并
      makeQuestion({ id: "q-4" }), // 没有 sources 字段
    ];
    expect(buildDeleteConfirmMessage(selected)).toBe(
      "确定永久删除已选的 4 道题吗？其中 2 道在题库里合并了多份来源，会一并删除，共 5 份。\n\n此操作无法撤销；原试卷仍会保留。",
    );
  });
});

describe("SelectionBar 范围操作（14 D4）", () => {
  const priv = () => makeQuestion({ id: "p", visibility: "private" });
  const school = () => makeQuestion({ id: "s", visibility: "school" });
  const pub = () => makeQuestion({ id: "u", visibility: "public" });

  it("selectionCapabilities：公共题只读；私人题可共享；校本题只有「我的」范围才能共享 / 取消共享", () => {
    expect(selectionCapabilities([pub()], true)).toEqual({ readOnly: true, canShare: false, canUnshare: false });
    expect(selectionCapabilities([priv(), pub()], true)).toEqual({ readOnly: true, canShare: false, canUnshare: false });
    expect(selectionCapabilities([priv()], false)).toEqual({ readOnly: false, canShare: true, canUnshare: false });
    expect(selectionCapabilities([school()], false)).toEqual({ readOnly: false, canShare: false, canUnshare: false });
    expect(selectionCapabilities([school()], true)).toEqual({ readOnly: false, canShare: true, canUnshare: true });
    expect(selectionCapabilities([priv(), school()], true)).toEqual({ readOnly: false, canShare: true, canUnshare: false });
    expect(selectionCapabilities([], true)).toEqual({ readOnly: false, canShare: false, canUnshare: false });
  });

  it("选中公共题：不出现「移动到…」与删除，仍有「去组卷」", async () => {
    await render(baseProps({ selected: [pub()], onSetVisibility: vi.fn(), ownedScope: true }));
    await flushMotion();
    expect(toolbar()).not.toBeNull();
    expect(mounted.container.querySelector(".move-selected")).toBeNull();
    expect(deleteButton()).toBeNull();
    expect(mounted.container.querySelector("[data-share-selected]")).toBeNull();
    const link = [...mounted.container.querySelectorAll("a")].find((anchor) => anchor.textContent?.includes("去组卷"));
    expect(link?.getAttribute("href")).toBe("/papers/new?ids=u");
  });

  it("选中私人题：有「共享到校本库」，点击回调 school；没有「取消共享」", async () => {
    const onSetVisibility = vi.fn();
    await render(baseProps({ selected: [priv()], onSetVisibility }));
    await flushMotion();
    await click(mounted.container.querySelector("[data-share-selected]"));
    expect(onSetVisibility).toHaveBeenCalledWith("school");
    expect(mounted.container.querySelector("[data-unshare-selected]")).toBeNull();
  });

  it("「我的」范围里选中校本题：有「取消共享」，回调 private；不在「我的」范围没有", async () => {
    const onSetVisibility = vi.fn();
    await render(baseProps({ selected: [school()], onSetVisibility, ownedScope: true }));
    await flushMotion();
    await click(mounted.container.querySelector("[data-unshare-selected]"));
    expect(onSetVisibility).toHaveBeenCalledWith("private");

    await render(baseProps({ selected: [school()], onSetVisibility, ownedScope: false }));
    await flushMotion();
    expect(mounted.container.querySelector("[data-unshare-selected]")).toBeNull();
  });

  it("pending 时共享按钮禁用；没传 onSetVisibility 则不显示", async () => {
    await render(baseProps({ selected: [priv()], onSetVisibility: vi.fn(), pending: true }));
    await flushMotion();
    expect(mounted.container.querySelector<HTMLButtonElement>("[data-share-selected]")!.disabled).toBe(true);
    await render(baseProps({ selected: [priv()] }));
    await flushMotion();
    expect(mounted.container.querySelector("[data-share-selected]")).toBeNull();
  });
});
