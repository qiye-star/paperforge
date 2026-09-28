/**
 * 卷库中栏：检索框（300ms 防抖后写 URL，`replace`）、排序、列表 / 网格；列表列照画板 J-Papers：
 * 名称、学科、题数、总分、版式（预设名）、文件夹路径、修改时间。
 *
 * 行点击 = 选中（调用方写 `paper=`，`push`）；双击 / 回车 = 继续编辑。空状态按情形说话。
 */
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Link } from "react-router";
import { Search } from "lucide-react";
import { formatScore, presetByKey } from "@jianti/domain";
import type { components } from "@jianti/api-client";

import type { LibrarySort, LibraryState, LibraryView } from "./libraryUrl";
import { folderPath, formatUpdatedAt } from "./paperLibraryModel";

type PaperFolder = components["schemas"]["PaperFolderOut"];
type PaperSummary = components["schemas"]["PaperSummaryOut"];

/** 旧版检索是本地过滤，这里防抖只为不在每个字上刷地址栏历史 / 重排列表。 */
export const LIBRARY_SEARCH_DEBOUNCE_MS = 300;

const SORT_OPTIONS: ReadonlyArray<{ value: LibrarySort; label: string }> = [
  { value: "updated", label: "最近修改" },
  { value: "name", label: "名称" },
  { value: "questions", label: "题数" },
];

const VIEW_OPTIONS: ReadonlyArray<{ value: LibraryView; label: string }> = [
  { value: "list", label: "列表" },
  { value: "grid", label: "网格" },
];

/** 版式 / 文件夹（中栏 < 720px）、再加学科（中栏 < 500px，三栏布局在 1280 宽下就是这样）在中栏变窄时
 * 依次让位给名称列——详情栏本来就重复展示这三项。`paper-row-version`/`paper-row-folder`/`paper-row-subject`
 * 类名是 `library.css` 里那两条 `@container` 规则的挂钩，头部与数据行共用同一份类名列表以保持对齐。 */
const ROW_HEAD_COLUMNS: ReadonlyArray<{ label: string; className?: string }> = [
  { label: "名称" },
  { label: "学科", className: "paper-row-subject" },
  { label: "题数" },
  { label: "总分" },
  { label: "版式", className: "paper-row-version" },
  { label: "文件夹", className: "paper-row-folder" },
  { label: "修改时间" },
];

export type PaperTableProps = {
  papers: readonly PaperSummary[];
  folders: readonly PaperFolder[];
  state: LibraryState;
  /** 卷库里一份试卷都没有（决定空状态的说法）。 */
  libraryEmpty: boolean;
  onSearch(q: string): void;
  onSort(sort: LibrarySort): void;
  onView(view: LibraryView): void;
  onSelect(paperId: string): void;
  onOpen(paperId: string): void;
};

function SearchField({ value, onCommit }: { value: string; onCommit(value: string): void }) {
  const [draft, setDraft] = useState(value);
  const [committed, setCommitted] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 地址栏的 q 被别处改了（切文件夹清空检索、后退）→ 输入框跟上，并作废还没触发的防抖。
  if (value !== committed) {
    setCommitted(value);
    setDraft(value);
  }
  useEffect(() => {
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [value]);

  function change(next: string) {
    setDraft(next);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      onCommit(next);
    }, LIBRARY_SEARCH_DEBOUNCE_MS);
  }

  return (
    <label className="paper-search">
      <Search size={14} aria-hidden="true" />
      <input aria-label="搜索试卷" placeholder="搜索试卷名称" value={draft} onChange={(event) => change(event.target.value)} />
    </label>
  );
}

function presetName(paper: PaperSummary): string {
  return presetByKey(paper.presetKey).name;
}

function locationLabel(paper: PaperSummary, folders: readonly PaperFolder[]): string {
  return folderPath(paper.folderId, folders) || "根目录";
}

function EmptyState({ libraryEmpty, q }: { libraryEmpty: boolean; q: string }) {
  if (libraryEmpty) {
    return (
      <div className="paper-library-empty">
        <p>还没有试卷，去题库选题组一份</p>
        <Link className="btn btn-small" to="/bank">
          去题库选题
        </Link>
      </div>
    );
  }
  if (q.trim()) {
    return (
      <div className="paper-library-empty">
        <p>没有找到“{q.trim()}”相关的试卷</p>
      </div>
    );
  }
  return (
    <div className="paper-library-empty">
      <p>这个文件夹里还没有试卷</p>
    </div>
  );
}

export function PaperTable({
  papers,
  folders,
  state,
  libraryEmpty,
  onSearch,
  onSort,
  onView,
  onSelect,
  onOpen,
}: PaperTableProps) {
  function onKeyDown(event: KeyboardEvent, paperId: string) {
    if (event.key === "Enter") {
      event.preventDefault();
      onOpen(paperId);
    } else if (event.key === " ") {
      event.preventDefault();
      onSelect(paperId);
    }
  }

  const interaction = (paperId: string) => ({
    tabIndex: 0,
    onClick: () => onSelect(paperId),
    onDoubleClick: () => onOpen(paperId),
    onKeyDown: (event: KeyboardEvent) => onKeyDown(event, paperId),
  });

  return (
    <section aria-label="试卷列表" className="card paper-table">
      <div className="paper-table-toolbar">
        <SearchField value={state.q} onCommit={onSearch} />
        <label className="paper-sort">
          <select aria-label="排序" value={state.sort} onChange={(event) => onSort(event.target.value as LibrarySort)}>
            {SORT_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <span className="paper-table-spacer" />
        <div className="paper-view-switch" role="group" aria-label="视图">
          {VIEW_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              aria-pressed={state.view === option.value}
              onClick={() => onView(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      {papers.length === 0 ? (
        <EmptyState libraryEmpty={libraryEmpty} q={state.q} />
      ) : state.view === "grid" ? (
        <ul className="paper-grid">
          {papers.map((paper) => (
            <li key={paper.id}>
              <div
                className="paper-tile"
                role="button"
                data-paper-id={paper.id}
                aria-pressed={state.paper === paper.id}
                {...interaction(paper.id)}
              >
                <strong className="paper-tile-title">{paper.title}</strong>
                <span className="paper-tile-meta">
                  {paper.subject} · {paper.questionCount} 题 · {formatScore(paper.totalScore)} 分
                </span>
                <span className="paper-tile-meta">
                  {presetName(paper)} · {locationLabel(paper, folders)}
                </span>
                <span className="paper-tile-meta">{formatUpdatedAt(paper.updatedAt)}</span>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <div className="paper-rows" role="grid" aria-label="试卷" aria-rowcount={papers.length + 1}>
          <div className="paper-row-head" role="row">
            {ROW_HEAD_COLUMNS.map((column) => (
              <span key={column.label} role="columnheader" className={column.className}>
                {column.label}
              </span>
            ))}
          </div>
          {papers.map((paper) => (
            <div
              key={paper.id}
              className="paper-row"
              role="row"
              data-paper-id={paper.id}
              aria-selected={state.paper === paper.id}
              {...interaction(paper.id)}
            >
              <span role="gridcell" className="paper-row-title" title={paper.title}>
                {paper.title}
              </span>
              <span role="gridcell" className="paper-row-subject">
                {paper.subject}
              </span>
              <span role="gridcell">{paper.questionCount}</span>
              <span role="gridcell">{formatScore(paper.totalScore)}</span>
              <span role="gridcell" className="muted paper-row-version">
                {presetName(paper)}
              </span>
              <span role="gridcell" className="muted paper-row-folder">
                {locationLabel(paper, folders)}
              </span>
              <span role="gridcell" className="muted">
                {formatUpdatedAt(paper.updatedAt)}
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
