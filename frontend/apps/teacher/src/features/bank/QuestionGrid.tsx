/**
 * 题库的题目列表/平铺视图 —— docs/rebuild/11 Task 14、旧 `components/QuestionBank.tsx` 的
 * `.bank-content`/`.question-cards`/`.bank-pagination` 一节拆出来。
 *
 * 纯 props-in / callbacks-out：分页、选择、展开状态全部由容器（`BankPage`，Task 12）持有，
 * 这里只渲染 `items` 与转发回调，不做二次请求也不认识 URL。每张题卡交给 `QuestionCard`；
 * 「设为主版本」「拆开」两个合并动作原样透传给它（本组件不直接用 `useSetQuestionMergeMain`/
 * `useOptOutQuestionMerge`，12 阶段的 `QuestionPicker` 复用同一套组件时不需要这两个能力，
 * 容器可以传空实现）。
 *
 * 09c §7.6 / §7.11 / §7.12：列表头（勾选当前页 `Checkbox` · 位置 · 「N 道题」`CountUp`）；首次加载是骨架行；
 * 卡片由 `AnimatedList` / `AnimatedItem` 负责离场淡出、留下的滑到新位置、新来的错峰进入（只在 `staggerKey`
 * 变化后的第一批数据错峰）；列表 ↔ 平铺时同一批卡片滑到新位置（`key` 不随视图变）；空状态由页面传入。
 */
import type { ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { AnimatedList, Checkbox, CountUp, EmptyState, LoopMark, SkeletonRows } from "@jianti/ui";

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
  /** 「编辑」（T11 接到编辑面板）。 */
  onEdit: (questionId: string) => void;
  /** 点来源链接（T11 接到编辑面板 + 原卷对照）。 */
  onOpenSource: (questionId: string, sourceQuestionId: string) => void;
  /** 单题「共享到校本库」（传了才在私人题卡片上显示，14 D4）。 */
  onShare?: (questionId: string) => void;
  /** 单题「取消共享」（页面确认是自己的校本题时才传）。 */
  onUnshare?: (questionId: string) => void;
  sharePending?: boolean;
  /** 换了它才算「新的一页」、卡片错峰进入；筛选与翻页不换。 */
  staggerKey: string;
  /** 列表头左侧的位置（页面传 `nav.explorer-addressbar`）。 */
  crumbs?: ReactNode;
  /** 首次加载（还没有任何数据）：显示骨架行。 */
  isFirstLoad?: boolean;
  /** 没有题目时的空状态；缺省按 `emptyReason` 选文案的 `EmptyState`。 */
  emptyState?: ReactNode;
  isFetching: boolean;
  pagination: Pagination;
  onPageChange: (page: number) => void;
  /** 刚保存过的那张卡片（轻闪一下，09c §7.9）。 */
  flashId?: string | null;
  /** 追加在 `.bank-content` 后面的类名——题库页的资源管理器布局传 `explorer-content`，弹窗里复用时不传。 */
  className?: string;
  /** 列表为空时说哪一句（`bankFilters.ts::bankEmptyReason`）；缺省「没有符合条件的题目」。 */
  emptyReason?: BankEmptyReason;
}

const EMPTY_TITLES: Record<BankEmptyReason, string> = {
  folder: "这个文件夹还是空的",
  unfiled: "没有未分类的题目",
  filtered: "没有符合条件的题目",
  mine: "你还没有自己的题目，上传试卷并审核入库后会出现在这里",
  school: "校本库里还没有题目，在「我的」里选中题目点「共享到校本库」，同校教师就能用",
  public: "公共题库暂时还没有题目",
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
  onEdit,
  onOpenSource,
  onShare,
  onUnshare,
  sharePending = false,
  staggerKey,
  crumbs,
  isFirstLoad = false,
  emptyState,
  isFetching,
  pagination,
  onPageChange,
  flashId = null,
  className,
  emptyReason = "filtered",
}: QuestionGridProps) {
  const allPageSelected = items.length > 0 && items.every((item) => selectedIds.has(item.id));
  const somePageSelected = !allPageSelected && items.some((item) => selectedIds.has(item.id));

  return (
    <div className={className ? `bank-content ${className}` : "bank-content"}>
      <div className="bank-list-head list-head">
        <Checkbox
          checked={allPageSelected ? true : somePageSelected ? "mixed" : false}
          disabled={!items.length}
          onChange={onToggleSelectPage}
          ariaLabel={allPageSelected ? "取消选择当前页" : "选择当前页"}
        />
        {crumbs ? <span className="crumbs">{crumbs}</span> : null}
        <span className="list-head-count">
          {isFetching ? (
            <>
              <LoopMark size={14} animated tone="current" /> 查询中…
            </>
          ) : (
            <>
              <b>
                <CountUp value={pagination.total} />
              </b>{" "}
              道题
            </>
          )}
        </span>
        {!isFetching && pagination.pageCount > 1 ? (
          <small className="list-head-page">
            第 {pagination.page} / {pagination.pageCount} 页
          </small>
        ) : null}
      </div>

      {isFirstLoad ? (
        <SkeletonRows rows={6} variant="question" label="正在加载题库…" />
      ) : (
        <AnimatedList staggerKey={staggerKey} hasData className={`question-cards ${view}${isFetching ? " loading" : ""}`}>
          {items.map((item, index) => (
            <QuestionCard
              key={item.id}
              index={index}
              question={item}
              selected={selectedIds.has(item.id)}
              expanded={expandedIds.has(item.id)}
              onToggleSelect={() => onToggleSelect(item.id)}
              onToggleExpand={() => onToggleExpand(item.id)}
              onGenerateVariation={() => onGenerateVariation(item.id)}
              onSelectGroup={onSelectGroup}
              onSetMain={onSetMain}
              onOptOut={onOptOut}
              onEdit={onEdit}
              onOpenSource={onOpenSource}
              onShare={onShare}
              onUnshare={onUnshare}
              sharePending={sharePending}
              flash={flashId === item.id}
            />
          ))}
        </AnimatedList>
      )}

      {!items.length && !isFetching && !isFirstLoad
        ? (emptyState ?? <EmptyState title={EMPTY_TITLES[emptyReason]} className="explorer-empty" />)
        : null}

      {pagination.pageCount > 1 ? (
        <nav className="bank-pagination" aria-label="题库分页">
          <button
            type="button"
            className="btn btn-sm"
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
            className="btn btn-sm"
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
