// @vitest-environment happy-dom
/**
 * 标签体系页：运营的树编辑（新增下级 / 同级、改名、排序、移动、停用、删除）与错误码映射（tag_in_use → 改为停用），
 * 校管的合并视图（平台标签只读、本校可编辑）、词表说明。取数钩子换成可控假体。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import { ApiError, type TagCatalogItem } from "@jianti/api-client";
import { clickEl, createUiMount, dialogByTitle, flushMotion, pickOption, submitPrompt, type UiMounted } from "@jianti/ui/test-utils";

const h = vi.hoisted(() => ({
  audience: "ops" as "ops" | "school",
  useTagCatalog: vi.fn(),
  useCreateTag: vi.fn(),
  useUpdateTag: vi.fn(),
  useDeleteTag: vi.fn(),
}));

vi.mock("../../audience", () => ({ useAudience: () => h.audience }));
vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return { ...actual, useTagCatalog: h.useTagCatalog, useCreateTag: h.useCreateTag, useUpdateTag: h.useUpdateTag, useDeleteTag: h.useDeleteTag };
});

import TagsPage from "./TagsPage";

function tag(id: string, patch: Partial<TagCatalogItem> = {}): TagCatalogItem {
  return {
    id,
    name: `标签${id}`,
    parentId: null,
    readOnly: false,
    retired: false,
    retiredAt: null,
    scope: "platform",
    sortOrder: 0,
    stage: "middle",
    subject: "数学",
    usageCount: 0,
    ...patch,
  };
}

let mounted: UiMounted;
let create: { mutateAsync: ReturnType<typeof vi.fn> };
let update: { mutateAsync: ReturnType<typeof vi.fn> };
let remove: { mutateAsync: ReturnType<typeof vi.fn> };
const refetch = vi.fn();

function catalog(items: TagCatalogItem[]) {
  h.useTagCatalog.mockReturnValue({ data: { items }, isPending: false, isError: false, refetch });
}

const $ = (selector: string) => mounted.container.querySelector<HTMLElement>(selector);

beforeEach(() => {
  h.audience = "ops";
  mounted = createUiMount();
  create = { mutateAsync: vi.fn().mockResolvedValue({}) };
  update = { mutateAsync: vi.fn().mockResolvedValue({}) };
  remove = { mutateAsync: vi.fn().mockResolvedValue(undefined) };
  h.useCreateTag.mockReturnValue(create);
  h.useUpdateTag.mockReturnValue(update);
  h.useDeleteTag.mockReturnValue(remove);
  catalog([
    tag("a", { sortOrder: 0, usageCount: 12 }),
    tag("a1", { parentId: "a", sortOrder: 0 }),
    tag("a2", { parentId: "a", sortOrder: 1 }),
    tag("b", { sortOrder: 1, retired: true }),
  ]);
});

afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("TagsPage 运营（平台目录）", () => {
  it("按学科学段取数；树按层级渲染，显示使用数与已停用，并说明词表范围", async () => {
    await mounted.render(<TagsPage />);
    expect(h.useTagCatalog.mock.calls.at(-1)).toEqual(["platform", { subject: "数学", stage: "middle" }]);
    const text = mounted.container.textContent ?? "";
    expect(text).toContain("系统预置 ∪ 平台目录 ∪ 各校自己的目录");
    expect($('[data-usage="a"]')?.textContent).toBe("12 道题使用");
    expect($('[data-usage="a1"]')?.textContent).toBe("未使用");
    expect($('[data-tag-id="b"]')?.textContent).toContain("已停用");
    expect($('[data-tag-id="a1"]')?.getAttribute("style")).toContain("--depth: 1");
  });

  it("切换学科 / 学段重新取数", async () => {
    await mounted.render(<TagsPage />);
    await pickOption("学科", "物理");
    expect(h.useTagCatalog.mock.calls.at(-1)).toEqual(["platform", { subject: "物理", stage: "middle" }]);
    await clickEl([...mounted.container.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent === "高中"));
    expect(h.useTagCatalog.mock.calls.at(-1)).toEqual(["platform", { subject: "物理", stage: "high" }]);
  });

  it("新增下级 / 同级 / 顶层：带学科学段与上级", async () => {
    await mounted.render(<TagsPage />);
    await clickEl($('[data-add-child="a"]'));
    await flushMotion();
    await submitPrompt("在「标签a」下新增标签", " 二次函数 ");
    expect(create.mutateAsync).toHaveBeenLastCalledWith({ subject: "数学", stage: "middle", name: "二次函数", parentId: "a" });
    await clickEl($('[data-add-sibling="a1"]'));
    await flushMotion();
    await submitPrompt("新增与「标签a1」同级的标签", "反比例");
    expect(create.mutateAsync).toHaveBeenLastCalledWith({ subject: "数学", stage: "middle", name: "反比例", parentId: "a" });
    await clickEl($(".tags-add-root"));
    await flushMotion();
    await submitPrompt("新增顶层平台标签", "统计");
    expect(create.mutateAsync).toHaveBeenLastCalledWith({ subject: "数学", stage: "middle", name: "统计", parentId: null });
  });

  it("改名：被使用的标签 409 tag_in_use → 提示并给「改为停用」，点击后发 retired:true", async () => {
    update.mutateAsync.mockRejectedValueOnce(new ApiError("tag_in_use", 409, "x", {}));
    await mounted.render(<TagsPage />);
    await clickEl($('[data-rename="a"]'));
    await flushMotion();
    await submitPrompt("给「标签a」改名", "新名字");
    expect(update.mutateAsync).toHaveBeenLastCalledWith({ id: "a", body: { name: "新名字" } });
    expect($("[data-tag-notice]")?.textContent).toContain("已经被题目使用，不能改名");
    await clickEl($("[data-offer-retire]"));
    await flushMotion();
    expect(update.mutateAsync).toHaveBeenLastCalledWith({ id: "a", body: { retired: true } });
    expect($("[data-tag-notice]")).toBeNull();
  });

  it("已使用的标签删除键禁用；未使用的删除需确认", async () => {
    await mounted.render(<TagsPage />);
    expect(($('[data-delete="a"]') as HTMLButtonElement).disabled).toBe(true);
    await clickEl($('[data-delete="a2"]'));
    await flushMotion();
    expect(remove.mutateAsync).not.toHaveBeenCalled();
    await clickEl(dialogByTitle("删除「标签a2」").querySelector("[data-dialog-confirm]"));
    await flushMotion();
    expect(remove.mutateAsync).toHaveBeenCalledWith("a2");
  });

  it("删除时服务端仍说在用（并发）：提示 tag_in_use 并给停用入口", async () => {
    remove.mutateAsync.mockRejectedValue(new ApiError("tag_in_use", 409, "x", {}));
    await mounted.render(<TagsPage />);
    await clickEl($('[data-delete="a2"]'));
    await flushMotion();
    await clickEl(dialogByTitle("删除「标签a2」").querySelector("[data-dialog-confirm]"));
    await flushMotion();
    expect($("[data-tag-notice]")?.textContent).toContain("不能删除");
    expect($("[data-offer-retire]")).not.toBeNull();
  });

  it("上移 / 下移：重排 sortOrder，边缘键禁用", async () => {
    await mounted.render(<TagsPage />);
    expect(($('[data-move-up="a1"]') as HTMLButtonElement).disabled).toBe(true);
    expect(($('[data-move-down="a2"]') as HTMLButtonElement).disabled).toBe(true);
    await clickEl($('[data-move-down="a1"]'));
    await flushMotion();
    expect(update.mutateAsync.mock.calls.map((call) => call[0])).toEqual([
      { id: "a2", body: { sortOrder: 0 } },
      { id: "a1", body: { sortOrder: 1 } },
    ]);
  });

  it("移到…：选新上级发 parentId；环错误映射成中文", async () => {
    update.mutateAsync.mockRejectedValueOnce(new ApiError("tag_parent_invalid", 422, "x", { reason: "cycle" }));
    await mounted.render(<TagsPage />);
    await clickEl($('[data-reparent="a1"]'));
    await flushMotion();
    await pickOption("新的上级", "标签b（已停用）");
    await clickEl(document.querySelector("[data-move-confirm]"));
    await flushMotion();
    expect(update.mutateAsync).toHaveBeenLastCalledWith({ id: "a1", body: { parentId: "b" } });
    expect($("[data-tag-notice]")?.textContent).toContain("循环");
  });

  it("停用 / 恢复", async () => {
    await mounted.render(<TagsPage />);
    await clickEl($('[data-toggle-retire="a2"]'));
    expect(update.mutateAsync).toHaveBeenLastCalledWith({ id: "a2", body: { retired: true } });
    await clickEl($('[data-toggle-retire="b"]'));
    expect(update.mutateAsync).toHaveBeenLastCalledWith({ id: "b", body: { retired: false } });
  });

  it("重名 409 tag_name_taken 给出中文", async () => {
    create.mutateAsync.mockRejectedValue(new ApiError("tag_name_taken", 409, "x", {}));
    await mounted.render(<TagsPage />);
    await clickEl($(".tags-add-root"));
    await flushMotion();
    await submitPrompt("新增顶层平台标签", "重名");
    expect($("[data-tag-notice]")?.textContent).toContain("同名标签");
  });

  it("目录为空显示空状态", async () => {
    catalog([]);
    await mounted.render(<TagsPage />);
    expect(mounted.container.textContent).toContain("还没有目录标签");
  });
});

describe("TagsPage 校管（合并视图）", () => {
  beforeEach(() => {
    h.audience = "school";
    catalog([
      tag("p", { readOnly: true, scope: "platform", name: "平台函数" }),
      tag("p1", { readOnly: true, scope: "platform", parentId: "p", name: "平台一次函数" }),
      tag("s1", { scope: "school", name: "校本压轴", sortOrder: 0, usageCount: 3 }),
      tag("s2", { scope: "school", name: "校本易错", sortOrder: 1 }),
    ]);
  });

  it("走 /school 目录；平台标签显示「平台标签」锁并且没有任何编辑键；说明含本校目录", async () => {
    await mounted.render(<TagsPage />);
    expect(h.useTagCatalog.mock.calls.at(-1)?.[0]).toBe("school");
    expect(mounted.container.textContent).toContain("系统预置 ∪ 平台目录 ∪ 本校目录");
    for (const id of ["p", "p1"]) {
      const row = $(`[data-tag-id="${id}"]`)!;
      expect(row.querySelector("[data-platform-tag]")?.textContent).toBe("平台标签");
      expect(row.getAttribute("data-tag-readonly")).toBe("");
      expect(row.querySelectorAll("button").length).toBe(0);
    }
    const own = $('[data-tag-id="s1"]')!;
    expect(own.querySelector("[data-platform-tag]")).toBeNull();
    expect(own.querySelector("[data-rename]")).not.toBeNull();
    expect(own.querySelector("[data-toggle-retire]")).not.toBeNull();
  });

  it("本校标签的上移下移只在本校兄弟之间；平台标签不能作为「移到」的上级", async () => {
    await mounted.render(<TagsPage />);
    expect(($('[data-move-up="s1"]') as HTMLButtonElement).disabled).toBe(true);
    expect(($('[data-move-down="s1"]') as HTMLButtonElement).disabled).toBe(false);
    await clickEl($('[data-reparent="s2"]'));
    await flushMotion();
    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="新的上级"]')!;
    await clickEl(trigger);
    const listbox = document.getElementById(trigger.getAttribute("aria-controls") ?? "")!;
    expect(listbox.textContent).toContain("校本压轴");
    expect(listbox.textContent).not.toContain("平台函数");
  });

  it("与平台标签重名 → tag_name_taken 中文提示", async () => {
    create.mutateAsync.mockRejectedValue(new ApiError("tag_name_taken", 409, "x", {}));
    await mounted.render(<TagsPage />);
    await clickEl($(".tags-add-root"));
    await flushMotion();
    await submitPrompt("新增顶层本校标签", "平台函数");
    expect($("[data-tag-notice]")?.textContent).toContain("不能与平台标签重名");
  });
});
