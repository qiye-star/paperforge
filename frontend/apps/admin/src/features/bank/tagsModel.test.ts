import { describe, expect, it } from "vitest";

import { ApiError, type TagCatalogItem } from "@jianti/api-client";

import { ROOT_VALUE, buildTree, descendantIds, describeTagError, editableSiblings, flattenTree, parentChoices, reorderPatches } from "./tagsModel";

function tag(id: string, patch: Partial<TagCatalogItem> = {}): TagCatalogItem {
  return {
    id,
    name: id,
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

describe("buildTree / flattenTree", () => {
  it("按 parentId 建树，同级按 sortOrder 再按名称；孤儿当作根", () => {
    const items = [
      tag("b", { sortOrder: 2 }),
      tag("a", { sortOrder: 1 }),
      tag("a2", { parentId: "a", sortOrder: 2 }),
      tag("a1", { parentId: "a", sortOrder: 1 }),
      tag("orphan", { parentId: "missing", sortOrder: 9 }),
    ];
    const flat = flattenTree(buildTree(items));
    expect(flat.map((node) => [node.item.id, node.depth])).toEqual([
      ["a", 0],
      ["a1", 1],
      ["a2", 1],
      ["b", 0],
      ["orphan", 0],
    ]);
  });

  it("校管合并视图：同层平台标签在前、本校标签在后", () => {
    const items = [tag("mine", { scope: "school", sortOrder: 0 }), tag("plat", { scope: "platform", readOnly: true, sortOrder: 5 })];
    expect(buildTree(items).map((node) => node.item.id)).toEqual(["plat", "mine"]);
  });

  it("数据里有环时不会死循环，每个标签最多出现一次", () => {
    const flat = flattenTree(buildTree([tag("x", { parentId: "y" }), tag("y", { parentId: "x" })]));
    expect(flat.length).toBeLessThanOrEqual(2);
  });
});

describe("parentChoices", () => {
  const items = [tag("root"), tag("child", { parentId: "root" }), tag("grand", { parentId: "child" }), tag("other"), tag("plat", { readOnly: true, scope: "platform" })];

  it("不含自己与自己的下级；带顶层选项", () => {
    expect(descendantIds(items, "root")).toEqual(new Set(["child", "grand"]));
    const values = parentChoices(items, items[0] as TagCatalogItem, false).map((choice) => choice.value);
    expect(values).toEqual([ROOT_VALUE, "other", "plat"]);
  });

  it("校管只能挂在可编辑（本校）标签下", () => {
    const values = parentChoices(items, items[3] as TagCatalogItem, true).map((choice) => choice.value);
    expect(values).not.toContain("plat");
    expect(values).toContain("root");
  });
});

describe("reorderPatches", () => {
  const siblings = [tag("a", { sortOrder: 0 }), tag("b", { sortOrder: 1 }), tag("c", { sortOrder: 2 })];

  it("下移：与后一位交换，只带变化的", () => {
    expect(reorderPatches(siblings, "a", "down")).toEqual([
      { id: "b", sortOrder: 0 },
      { id: "a", sortOrder: 1 },
    ]);
  });

  it("上移一位", () => {
    expect(reorderPatches(siblings, "c", "up")).toEqual([
      { id: "c", sortOrder: 1 },
      { id: "b", sortOrder: 2 },
    ]);
  });

  it("在边缘不动", () => {
    expect(reorderPatches(siblings, "a", "up")).toEqual([]);
    expect(reorderPatches(siblings, "c", "down")).toEqual([]);
  });

  it("sortOrder 全相同也能落成 0..n-1", () => {
    const same = [tag("a"), tag("b"), tag("c")];
    // 新顺序 b,a,c → 0,1,2；b 现值已是 0，不重复写。
    expect(reorderPatches(same, "b", "up")).toEqual([
      { id: "a", sortOrder: 1 },
      { id: "c", sortOrder: 2 },
    ]);
  });

  it("editableSiblings 不含只读标签", () => {
    const list = [tag("p", { readOnly: true }), tag("m", { scope: "school" })];
    expect(editableSiblings(list, list[1] as TagCatalogItem).map((item) => item.id)).toEqual(["m"]);
  });
});

describe("describeTagError", () => {
  const err = (code: string, extra: Record<string, unknown> = {}) => new ApiError(code, 409, "x", extra);

  it("tag_in_use：删除与改名都给「改为停用」入口", () => {
    expect(describeTagError(err("tag_in_use"), "delete")).toMatchObject({ offerRetire: true });
    expect(describeTagError(err("tag_in_use"), "rename").message).toContain("不能改名");
    expect(describeTagError(err("tag_in_use"), "rename").offerRetire).toBe(true);
  });

  it("tag_parent_invalid 按 extra.reason 区分环与范围", () => {
    expect(describeTagError(err("tag_parent_invalid", { reason: "cycle" }), "move").message).toContain("循环");
    expect(describeTagError(err("tag_parent_invalid", { reason: "scope_mismatch" }), "move").message).toContain("同学科、同学段");
  });

  it("tag_name_taken / not_found / 未知码 / 网络", () => {
    expect(describeTagError(err("tag_name_taken"), "create").message).toContain("同名");
    expect(describeTagError(err("not_found"), "rename").message).toContain("不存在");
    expect(describeTagError(err("weird"), "create").message).toContain("weird");
    expect(describeTagError(new TypeError("net"), "create").message).toContain("网络");
  });
});
