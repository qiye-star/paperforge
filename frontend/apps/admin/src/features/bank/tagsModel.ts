/**
 * 标签目录页的纯逻辑：由扁平列表建树、排序（同级上移 / 下移的补丁计算）、可选上级、错误码文案（docs/rebuild/14 §4.2）。
 * 错误只按 `ApiError.code`（与 `extra.reason`）分支，不匹配 `detail` 文案（frontend/CLAUDE.md 硬规则）。
 */
import { ApiError, type TagCatalogItem } from "@jianti/api-client";

export interface TagNode {
  item: TagCatalogItem;
  depth: number;
  children: TagNode[];
}

function compareSiblings(a: TagCatalogItem, b: TagCatalogItem): number {
  // 平台标签在前（校管的合并视图里两者混在同一层），再按 sortOrder、名称。
  const scope = Number(a.scope === "school") - Number(b.scope === "school");
  return scope || a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, "zh-CN");
}

/** 找不到上级（被过滤掉或数据缺失）的标签当作根，不让它从界面上消失。 */
export function buildTree(items: readonly TagCatalogItem[]): TagNode[] {
  const byParent = new Map<string | null, TagCatalogItem[]>();
  const ids = new Set(items.map((item) => item.id));
  for (const item of items) {
    const key = item.parentId && ids.has(item.parentId) ? item.parentId : null;
    byParent.set(key, [...(byParent.get(key) ?? []), item]);
  }
  const visited = new Set<string>();
  const grow = (parent: string | null, depth: number): TagNode[] =>
    [...(byParent.get(parent) ?? [])]
      .sort(compareSiblings)
      .filter((item) => !visited.has(item.id))
      .map((item) => {
        visited.add(item.id);
        return { item, depth, children: grow(item.id, depth + 1) };
      });
  return grow(null, 0);
}

export function flattenTree(nodes: readonly TagNode[]): TagNode[] {
  return nodes.flatMap((node) => [node, ...flattenTree(node.children)]);
}

export function descendantIds(items: readonly TagCatalogItem[], id: string): Set<string> {
  const out = new Set<string>();
  const walk = (parent: string) => {
    for (const item of items) {
      if (item.parentId === parent && !out.has(item.id)) {
        out.add(item.id);
        walk(item.id);
      }
    }
  };
  walk(id);
  return out;
}

export interface ParentChoice {
  value: string;
  label: string;
}

export const ROOT_VALUE = "__root__";

/** 「移到…」可选的上级：不含自己与自己的下级；校管只能挂在本校自己的标签下（平台标签只读）。 */
export function parentChoices(items: readonly TagCatalogItem[], node: TagCatalogItem, editableOnly: boolean): ParentChoice[] {
  const banned = descendantIds(items, node.id);
  banned.add(node.id);
  const flat = flattenTree(buildTree(items));
  return [
    { value: ROOT_VALUE, label: "（顶层，没有上级）" },
    ...flat
      .filter((entry) => !banned.has(entry.item.id) && (!editableOnly || !entry.item.readOnly))
      .map((entry) => ({
        value: entry.item.id,
        label: `${"　".repeat(entry.depth)}${entry.item.name}${entry.item.retired ? "（已停用）" : ""}`,
      })),
  ];
}

export interface SortPatch {
  id: string;
  sortOrder: number;
}

/** 同一上级下可编辑的兄弟（按当前显示顺序）。 */
export function editableSiblings(items: readonly TagCatalogItem[], node: TagCatalogItem): TagCatalogItem[] {
  return items
    .filter((item) => !item.readOnly && (item.parentId ?? null) === (node.parentId ?? null))
    .sort(compareSiblings);
}

/** 上移 / 下移一位；返回需要写回的 `sortOrder`（重排为 0..n-1，只带与现值不同的）。已在边缘返回空数组。 */
export function reorderPatches(siblings: readonly TagCatalogItem[], id: string, direction: "up" | "down"): SortPatch[] {
  const index = siblings.findIndex((item) => item.id === id);
  const target = direction === "up" ? index - 1 : index + 1;
  if (index < 0 || target < 0 || target >= siblings.length) return [];
  const order = siblings.map((item) => item.id);
  [order[index], order[target]] = [order[target] as string, order[index] as string];
  const current = new Map(siblings.map((item) => [item.id, item.sortOrder]));
  return order.flatMap((itemId, position) => (current.get(itemId) === position ? [] : [{ id: itemId, sortOrder: position }]));
}

export type TagAction = "create" | "rename" | "reorder" | "move" | "retire" | "delete";

export interface DescribedTagError {
  message: string;
  /** 改用「停用」代替改名 / 删除：提示条上给一个「改为停用」入口。 */
  offerRetire: boolean;
}

export function describeTagError(error: unknown, action: TagAction): DescribedTagError {
  if (!(error instanceof ApiError)) return { message: "网络异常，请稍后重试", offerRetire: false };
  switch (error.code) {
    case "tag_in_use":
      return {
        message:
          action === "delete"
            ? "这个标签已经被题目使用，不能删除。可以改为「停用」：停用后不再出现在推荐词表里，已挂的题不受影响。"
            : "这个标签已经被题目使用，不能改名。可以改为「停用」，再新建一个新名字的标签。",
        offerRetire: action === "delete" || action === "rename",
      };
    case "tag_name_taken":
      return { message: "同学科同学段下已经有同名标签（校本标签也不能与平台标签重名，包括已停用的）。", offerRetire: false };
    case "tag_parent_invalid":
      return {
        message:
          error.extra.reason === "cycle"
            ? "不能把标签移到它自己或它的下级之下，会形成循环。"
            : "上级标签必须与它同学科、同学段，校本标签的上级只能是本校标签。",
        offerRetire: false,
      };
    case "validation_failed":
      return { message: "名称不符合要求：不能为空，也不能过长。", offerRetire: false };
    case "not_found":
      return { message: "这个标签已经不存在或不可修改（平台标签对学校只读），列表已刷新。", offerRetire: false };
    case "forbidden":
      return { message: "当前账号没有维护标签目录的权限。", offerRetire: false };
    default:
      return { message: `操作失败（${error.code}）`, offerRetire: false };
  }
}

/** 词表说明：识题与推荐标签使用的目录范围。 */
export function vocabularyNote(audience: "ops" | "school"): string {
  return audience === "ops"
    ? "识题、变式生成与推荐标签使用的词表 = 系统预置 ∪ 平台目录 ∪ 各校自己的目录，已停用的标签会从词表里去掉。你在这里维护的是「平台目录」，所有学校都会用到。"
    : "识题、变式生成与推荐标签使用的词表 = 系统预置 ∪ 平台目录 ∪ 本校目录，已停用的标签会从词表里去掉。平台标签由运营维护、这里只读；你可以在下面扩充本校自己的标签。";
}
