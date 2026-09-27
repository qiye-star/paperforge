/**
 * 试卷库的纯派生（docs/rebuild/12 Task 14，照旧 `components/PaperLibrary.tsx:64-79,159-174`）：
 * 文件夹路径、子文件夹、子树（移动文件夹时排除自身与子孙）、可见试卷（全局检索 / 按文件夹 + 三种排序）、修改时间文案。
 *
 * 数据只来自 `GET /paper-library`（服务端权威），这里不做任何修补；所有父链遍历都带环保护
 * （与后端 `folder_tree.py`、`features/bank/FolderTree.tsx` 同款）。
 */
import type { components } from "@jianti/api-client";

import type { LibraryState } from "./libraryUrl";

type PaperFolder = components["schemas"]["PaperFolderOut"];
type PaperSummary = components["schemas"]["PaperSummaryOut"];

type FolderLike = Pick<PaperFolder, "id" | "parentId" | "name">;

/** `A / B / C`（从根到自己）；`null` 与未知 id 给空串。 */
export function folderPath(id: string | null, folders: readonly FolderLike[]): string {
  if (!id) return "";
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const names: string[] = [];
  const visited = new Set<string>();
  let cursor = byId.get(id);
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    names.unshift(cursor.name);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  return names.join(" / ");
}

export function childFolders<T extends FolderLike>(parentId: string | null, folders: readonly T[]): T[] {
  return folders
    .filter((folder) => folder.parentId === parentId)
    .sort((left, right) => left.name.localeCompare(right.name, "zh-CN"));
}

/** 自身 + 全部子孙（移动文件夹的目标里要排除它们）。 */
export function folderSubtreeIds(id: string, folders: readonly FolderLike[]): Set<string> {
  const result = new Set<string>([id]);
  const queue = [id];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const folder of folders) {
      if (folder.parentId === current && !result.has(folder.id)) {
        result.add(folder.id);
        queue.push(folder.id);
      }
    }
  }
  return result;
}

/** 地址栏里的文件夹 id 不存在（被删了、链接过期）→ 回落「全部试卷」。 */
export function effectiveFolder(folder: LibraryState["folder"], folders: readonly FolderLike[]): LibraryState["folder"] {
  if (folder === "all" || folder === "root") return folder;
  return folders.some((item) => item.id === folder) ? folder : "all";
}

function compareUpdated(left: PaperSummary, right: PaperSummary): number {
  return Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
}

export function visiblePapers(
  papers: readonly PaperSummary[],
  folders: readonly FolderLike[],
  state: Pick<LibraryState, "folder" | "q" | "sort">,
): PaperSummary[] {
  const needle = state.q.trim().toLocaleLowerCase("zh-CN");
  let list: PaperSummary[];
  if (needle) {
    // 有检索词时**全局**检索，不看当前文件夹（旧版行为）。
    list = papers.filter((paper) =>
      `${paper.title} ${paper.subtitle} ${paper.subject} ${folderPath(paper.folderId, folders)}`
        .toLocaleLowerCase("zh-CN")
        .includes(needle),
    );
  } else {
    const folder = effectiveFolder(state.folder, folders);
    list =
      folder === "all"
        ? [...papers]
        : papers.filter((paper) => paper.folderId === (folder === "root" ? null : folder));
  }

  if (state.sort === "name") return list.sort((left, right) => left.title.localeCompare(right.title, "zh-CN"));
  if (state.sort === "questions") {
    return list.sort((left, right) => right.questionCount - left.questionCount || compareUpdated(left, right));
  }
  return list.sort(compareUpdated);
}

const pad = (value: number) => String(value).padStart(2, "0");

/** 今天 → `今天 HH:mm`；其余 → `M月D日`（本地时区）。 */
export function formatUpdatedAt(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const sameDay =
    date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return `今天 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}
