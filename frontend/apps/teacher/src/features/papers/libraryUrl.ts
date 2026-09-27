/**
 * 试卷库的地址栏状态（docs/rebuild/12 Task 14）：`/papers?folder=…&q=…&sort=…&view=…&paper=…`。
 * URL 是唯一真相（照 `features/bank/bankFilters.ts`）；默认值不写进 URL，地址保持干净，也便于 R20 的
 * 「保存后进 `/papers?paper={id}`」直接落在正确的视图上。
 */
export type LibrarySort = "updated" | "name" | "questions";
export type LibraryView = "list" | "grid";

export type LibraryState = {
  /** `all` = 全部试卷；`root` = 根目录（`folderId === null`）；其余是文件夹 id。 */
  folder: "all" | "root" | (string & {});
  q: string;
  sort: LibrarySort;
  view: LibraryView;
  paper: string | null;
};

export const DEFAULT_LIBRARY_STATE: LibraryState = Object.freeze({
  folder: "all",
  q: "",
  sort: "updated",
  view: "list",
  paper: null,
});

const SORTS: readonly LibrarySort[] = ["updated", "name", "questions"];
const VIEWS: readonly LibraryView[] = ["list", "grid"];

function pick<T extends string>(value: string | null, allowed: readonly T[], fallback: T): T {
  return value !== null && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

export function parseLibraryUrl(params: URLSearchParams): LibraryState {
  return {
    folder: params.get("folder") || DEFAULT_LIBRARY_STATE.folder,
    q: params.get("q") ?? "",
    sort: pick(params.get("sort"), SORTS, DEFAULT_LIBRARY_STATE.sort),
    view: pick(params.get("view"), VIEWS, DEFAULT_LIBRARY_STATE.view),
    paper: params.get("paper") || null,
  };
}

export function toLibraryParams(state: LibraryState): URLSearchParams {
  const params = new URLSearchParams();
  if (state.folder && state.folder !== DEFAULT_LIBRARY_STATE.folder) params.set("folder", state.folder);
  if (state.q.trim()) params.set("q", state.q);
  if (state.sort !== DEFAULT_LIBRARY_STATE.sort) params.set("sort", state.sort);
  if (state.view !== DEFAULT_LIBRARY_STATE.view) params.set("view", state.view);
  if (state.paper) params.set("paper", state.paper);
  return params;
}
