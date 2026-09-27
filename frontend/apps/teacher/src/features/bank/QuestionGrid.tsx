/**
 * 题库的题目列表/平铺视图 —— docs/rebuild/11 Task 14、旧 `components/QuestionBank.tsx` 的
 * `.bank-content`/`.question-cards`/`.bank-pagination` 一节拆出来。
 *
 * 纯 props-in / callbacks-out：分页、选择、展开状态全部由容器（`BankPage`，Task 12）持有，
 * 这里只渲染 `items` 与转发回调，不做二次请求也不认识 URL。每张题卡交给 `QuestionCard`；
 * 「设为主版本」「拆开」两个合并动作原样透传给它（本组件不直接用 `useSetQuestionMergeMain`/
 * `useOptOutQuestionMerge`，12 阶段的 `QuestionPicker` 复用同一套组件时不需要这两个能力，
 * 容器可以传空实现）。
 */
import { ChevronLeft, ChevronRight, Check, FolderOpen, LoaderCircle, SearchX } from "lucide-react";

import type { components } from "@jianti/api-client";
import type { BankEmptyReason } from "./bankFilters";
import { QuestionCard } from "./QuestionCard";

export type BankQuestionOut = components["schemas"]["BankQuestionOut"];
export type Pagination = components["schemas"]["Pagination"];

export interface QuestionGridProps {
  items: BankQuestionOut[];
  view: "list" | "tiles";
  selectedIds: ReadonlySet<string>;
  expandedIds: ReadonlySet<string>;
  onToggleSelect: (questionId: string) => void;
  onToggleSelectPage: () => void;
  onToggleExpand: (questionId: string) => void;
  onGenerateVariation: (questionId: string) => void;
  onSelectGroup: (memberQuestionIds: string[]) => void;
  /** 「设为主版本」，透传给每张 `QuestionCard`（10f，只经回调，不直接用 hook）。 */
  onSetMain: (questionId: string) => void;
  /** 「拆开」，同上。 */
  onOptOut: (questionId: string) => void;
  isFetching: boolean;
  pagination: Pagination;
  onPageChange: (page: number) => void;
  /** 追加在 `.bank-content` 后面的类名——题库页的资源管理器布局传 `explorer-content`，弹窗里复用时不传。 */
  className?: string;
  /** 列表为空时说哪一句（`bankFilters.ts::bankEmptyReason`）；缺省「没有符合条件的题目」。 */
  emptyReason?: BankEmptyReason;
}

const EMPTY_TITLES: Record<BankEmptyReason, string> = {
  folder: "这个文件夹还是空的",
  unfiled: "没有未分类的题目",
  filtered: "没有符合条件的题目",
};

export function QuestionGrid({
  items,
  view,
  selectedIds,
  expandedIds,
  onToggleSelect,
  onToggleSelectPage,
  onToggleExpand,
  onGenerateVariation,
  onSelectGroup,
  onSetMain,
  onOptOut,
  isFetching,
  pagination,
  onPageChange,
  className,
  emptyReason = "filtered",
}: QuestionGridProps) {
  const allPageSelected = items.length > 0 && items.every((item) => selectedIds.has(item.id));

  return (
    <div className={className ? `bank-content ${className}` : "bank-content"}>
      <div className="bank-list-head">
        <div>
          <button
            type="button"
            className={allPageSelected ? "active" : ""}
            onClick={onToggleSelectPage}
            disabled={!items.length}
            aria-label={allPageSelected ? "取消选择当前页" : "选择当前页"}
          >
            {allPageSelected ? <Check size={12} /> : null}
          </button>
          <span>
            {isFetching ? (
              <>
                <LoaderCircle size={12} className="spin" /> 查询中…
              </>
            ) : (
              `${pagination.total} 道题`
            )}
          </span>
          {!isFetching && pagination.pageCount > 1 ? (
            <small>
              第 {pagination.page} / {pagination.pageCount} 页
            </small>
          ) : null}
        </div>
      </div>

      <div className={`question-cards ${view}${isFetching ? " loading" : ""}`}>
        {items.map((item) => (
          <QuestionCard
            key={item.id}
            question={item}
            selected={selectedIds.has(item.id)}
            expanded={expandedIds.has(item.id)}
            onToggleSelect={() => onToggleSelect(item.id)}
            onToggleExpand={() => onToggleExpand(item.id)}
            onGenerateVariation={() => onGenerateVariation(item.id)}
            onSelectGroup={onSelectGroup}
            onSetMain={onSetMain}
            onOptOut={onOptOut}
          />
        ))}
      </div>

      {!items.length && !isFetching ? (
        <div className="empty-state explorer-empty">
          {emptyReason === "filtered" ? <SearchX size={42} /> : <FolderOpen size={42} />}
          <h2>{EMPTY_TITLES[emptyReason]}</h2>
        </div>
      ) : null}

      {pagination.pageCount > 1 ? (
        <nav className="bank-pagination" aria-label="题库分页">
          <button
            type="button"
            disabled={pagination.page <= 1 || isFetching}
            onClick={() => onPageChange(Math.max(1, pagination.page - 1))}
          >
            <ChevronLeft size={14} /> 上一页
          </button>
          <span>
            第 {pagination.page} / {pagination.pageCount} 页
          </span>
          <button
            type="button"
            disabled={pagination.page >= pagination.pageCount || isFetching}
            onClick={() => onPageChange(Math.min(pagination.pageCount, pagination.page + 1))}
          >
            下一页 <ChevronRight size={14} />
          </button>
        </nav>
      ) : null}
    </div>
  );
}
