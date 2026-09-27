/**
 * 试卷库页 `/papers`（docs/rebuild/12 Task 14，画板 J-Papers，壳内路由）。
 *
 * - 地址栏是唯一真相（`libraryUrl.ts`）：文件夹 / 排序 / 视图 / 选中用 `push`，检索用 `replace`（防抖在 `PaperTable`）。
 * - 数据只来自 `usePaperLibrary()`；写操作（Task 9 的 hook）成功后由 hook 失效重取——这里与子组件都**不做本地列表修补**
 *   （替代旧 `PaperLibrary.tsx` 的 5 处 `router.refresh()` + 本地 setState）。
 * - 三栏 `224px / 1fr / 340px`：`PaperFolderTree` / `PaperTable` / `PaperDetailsPanel`。
 */
import { useCallback, useMemo } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { usePaperLibrary } from "@jianti/api-client";

import { parseLibraryUrl, toLibraryParams, type LibraryState } from "./libraryUrl";
import { PaperDetailsPanel } from "./PaperDetailsPanel";
import { describePaperError } from "./paperErrors";
import { PaperFolderTree } from "./PaperFolderTree";
import { effectiveFolder, visiblePapers } from "./paperLibraryModel";
import { PaperTable } from "./PaperTable";

import "./library.css";

export function PaperLibraryPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const state = useMemo(() => parseLibraryUrl(searchParams), [searchParams]);
  const libraryQuery = usePaperLibrary();
  const folders = useMemo(() => libraryQuery.data?.folders ?? [], [libraryQuery.data]);
  const papers = useMemo(() => libraryQuery.data?.papers ?? [], [libraryQuery.data]);

  const update = useCallback(
    (patch: Partial<LibraryState>, replace = false) => {
      setSearchParams((previous) => toLibraryParams({ ...parseLibraryUrl(previous), ...patch }), { replace });
    },
    [setSearchParams],
  );

  const folder = effectiveFolder(state.folder, folders);
  const visible = useMemo(
    () => visiblePapers(papers, folders, { folder, q: state.q, sort: state.sort }),
    [papers, folders, folder, state.q, state.sort],
  );
  const selected = papers.find((paper) => paper.id === state.paper) ?? null;

  const openPaper = useCallback((paperId: string) => navigate(`/papers/${encodeURIComponent(paperId)}`), [navigate]);

  return (
    <div className="page-shell paper-library-page">
      <header className="page-header paper-library-header">
        <div>
          <span className="eyebrow">备课 / 卷库</span>
          <div className="paper-library-title-row">
            <h1>卷库</h1>
            <span className="paper-library-count">{papers.length} 份试卷 · 组卷保存后自动放到这里</span>
          </div>
        </div>
        <Link className="btn btn-primary paper-library-new" to="/papers/new">
          新建试卷
        </Link>
      </header>

      {libraryQuery.isPending ? (
        <div className="card paper-library-status" role="status">
          正在加载卷库…
        </div>
      ) : libraryQuery.isError ? (
        <div className="card paper-library-status" role="alert">
          <p>{describePaperError(libraryQuery.error)}</p>
          <button type="button" className="btn btn-small" onClick={() => void libraryQuery.refetch()}>
            重试
          </button>
        </div>
      ) : (
        <div className="paper-library-columns">
          <PaperFolderTree
            folders={folders}
            papers={papers}
            current={folder}
            // 切文件夹 = 离开全局检索（旧版行为），选中随之清掉。
            onSelect={(next) => update({ folder: next, q: "", paper: null })}
            onFolderDeleted={(folderId) => {
              if (state.folder === folderId) update({ folder: "all" }, true);
            }}
          />
          <PaperTable
            papers={visible}
            folders={folders}
            state={{ ...state, folder }}
            libraryEmpty={papers.length === 0}
            onSearch={(q) => update({ q }, true)}
            onSort={(sort) => update({ sort })}
            onView={(view) => update({ view })}
            onSelect={(paperId) => {
              if (paperId !== state.paper) update({ paper: paperId });
            }}
            onOpen={openPaper}
          />
          <PaperDetailsPanel
            summary={selected}
            folders={folders}
            onSelect={(paperId) => update({ paper: paperId })}
            onDeleted={() => update({ paper: null }, true)}
          />
        </div>
      )}
    </div>
  );
}
