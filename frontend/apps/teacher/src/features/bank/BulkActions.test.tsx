// @vitest-environment happy-dom
/**
 * 命令条（`BulkActions`，docs/rebuild/11 Task 15 brief）的展示契约：
 *
 * 1. 「新建文件夹」始终可点；无选择时不渲染移动/删除；
 * 2. 移动下拉的选项是「未分类」+ 每个文件夹的完整路径（`folderTrail`：防环、封顶 8 层）；
 * 3. 删除前 `window.confirm`，文案含合并卡片的 M/K 那一句（`sources.length > 1`）；
 * 4. `pending` 时移动/删除一律禁用；`error` 按 prop 原样展示（文案由调用方翻译，这里不做分支）；
 * 5. 列表/平铺切换按 `view` 高亮，点击回传对应值；
 * 6. 计数（选中数量、文件夹路径）全部来自 props，组件自己不做任何本地加减。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { BulkActions, buildDeleteConfirmMessage, type BulkActionsProps, type QuestionFolderOut } from "./BulkActions";
import { makeFolder, makeQuestion } from "./bankFixtures";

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
  vi.restoreAllMocks();
});

function baseProps(over: Partial<BulkActionsProps> = {}): BulkActionsProps {
  return {
    folders: [],
    selected: [],
    view: "list",
    pending: false,
    error: null,
    onCreateFolder: vi.fn(),
    onMove: vi.fn(),
    onDelete: vi.fn(),
    onViewChange: vi.fn(),
    ...over,
  };
}

async function render(props: BulkActionsProps): Promise<void> {
  await act(async () => {
    root.render(<BulkActions {...props} />);
  });
}

async function click(element: Element | null | undefined): Promise<void> {
  if (!element) throw new Error("click: 元素不存在");
  await act(async () => {
    (element as HTMLElement).click();
  });
}

const selectValueSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;

async function chooseOption(select: HTMLSelectElement | null, value: string): Promise<void> {
  if (!select) throw new Error("chooseOption: 找不到 select");
  await act(async () => {
    selectValueSetter.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function moveSelect(): HTMLSelectElement | null {
  return container.querySelector(".move-selected select");
}

function deleteButton(): HTMLButtonElement | null {
  return container.querySelector(".bank-delete-selected");
}

describe("BulkActions", () => {
  it("新建文件夹始终可点，调用 onCreateFolder", async () => {
    const props = baseProps();
    await render(props);
    const btn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("新建文件夹"))!;
    await click(btn);
    expect(props.onCreateFolder).toHaveBeenCalledOnce();
  });

  it("无选择时不渲染移动下拉与删除按钮", async () => {
    await render(baseProps({ selected: [] }));
    expect(moveSelect()).toBeNull();
    expect(deleteButton()).toBeNull();
  });

  it("有选择时显示「移动 N 题到」，选项含未分类与每个文件夹的完整路径", async () => {
    const grandparent = makeFolder({ id: "f-a", name: "A", parentId: null });
    const parent = makeFolder({ id: "f-b", name: "B", parentId: "f-a" });
    const child = makeFolder({ id: "f-c", name: "C", parentId: "f-b" });
    const props = baseProps({ selected: [makeQuestion({ id: "q-1" }), makeQuestion({ id: "q-2" })], folders: [grandparent, parent, child] });
    await render(props);

    expect(container.querySelector(".move-selected span")!.textContent).toBe("移动 2 题到");
    const options = Array.from(moveSelect()!.querySelectorAll("option")).map((o) => ({
      value: o.getAttribute("value"),
      text: o.textContent,
      disabled: o.disabled,
    }));
    expect(options[0]).toEqual({ value: "", text: "选择文件夹", disabled: true });
    expect(options[1]).toEqual({ value: "unfiled", text: "未分类", disabled: false });
    expect(options[2]).toEqual({ value: "f-a", text: "A", disabled: false });
    expect(options[3]).toEqual({ value: "f-b", text: "A / B", disabled: false });
    expect(options[4]).toEqual({ value: "f-c", text: "A / B / C", disabled: false });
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

    const options = Array.from(moveSelect()!.querySelectorAll("option"));
    const cyclicOption = options.find((o) => o.getAttribute("value") === "f-5")!;
    expect(cyclicOption.textContent!.split(" / ")).toHaveLength(8);

    const deepOption = options.find((o) => o.getAttribute("value") === "c-9")!;
    expect(deepOption.textContent).toBe("L2 / L3 / L4 / L5 / L6 / L7 / L8 / L9");
  });

  it("选未分类调用 onMove(null)；选文件夹调用 onMove(folderId)，选完下拉回到占位项", async () => {
    const folder = makeFolder({ id: "f-1", name: "常用" });
    const props = baseProps({ selected: [makeQuestion()], folders: [folder] });
    await render(props);

    await chooseOption(moveSelect(), "unfiled");
    expect(props.onMove).toHaveBeenCalledWith(null);

    await chooseOption(moveSelect(), "f-1");
    expect(props.onMove).toHaveBeenCalledWith("f-1");
    expect(props.onMove).toHaveBeenCalledTimes(2);
    expect(moveSelect()!.value).toBe("");
  });

  it("删除前 window.confirm；取消不调用 onDelete，确认调用", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const props = baseProps({ selected: [makeQuestion({ id: "q-1" }), makeQuestion({ id: "q-2" })] });
    await render(props);

    await click(deleteButton());
    expect(confirm).toHaveBeenCalledWith(
      "确定永久删除已选的 2 道题吗？\n\n此操作无法撤销；原试卷仍会保留。",
    );
    expect(props.onDelete).not.toHaveBeenCalled();

    confirm.mockReturnValue(true);
    await click(deleteButton());
    expect(props.onDelete).toHaveBeenCalledOnce();
  });

  it("pending 时移动下拉与删除按钮禁用，且点删除不会弹确认", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const props = baseProps({ selected: [makeQuestion()], folders: [makeFolder()], pending: true });
    await render(props);

    expect(moveSelect()!.disabled).toBe(true);
    expect(deleteButton()!.disabled).toBe(true);

    await click(deleteButton());
    expect(confirm).not.toHaveBeenCalled();
    expect(props.onDelete).not.toHaveBeenCalled();
  });

  it("error 有值时展示；为 null/undefined 时不展示", async () => {
    await render(baseProps({ error: "有题目已被组卷或作业引用，不能删除" }));
    expect(container.querySelector('[role="alert"]')!.textContent).toBe("有题目已被组卷或作业引用，不能删除");

    await render(baseProps({ error: null }));
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("视图切换：active 类跟随 view，点击回传对应值", async () => {
    const props = baseProps({ view: "list" });
    await render(props);
    const [listBtn, tilesBtn] = Array.from(container.querySelectorAll(".view-switch button"));
    expect(listBtn!.className).toBe("active");
    expect(tilesBtn!.className).toBe("");

    await click(tilesBtn);
    expect(props.onViewChange).toHaveBeenCalledWith("tiles");

    await render(baseProps({ view: "tiles" }));
    const buttons = Array.from(container.querySelectorAll(".view-switch button"));
    expect(buttons[0]!.className).toBe("");
    expect(buttons[1]!.className).toBe("active");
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
