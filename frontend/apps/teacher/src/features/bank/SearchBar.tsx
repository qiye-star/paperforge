/**
 * 题库的检索栏 —— docs/rebuild/11 Task 14、旧 `components/QuestionBank.tsx` 的 `.bank-toolbar` 一节拆出来。
 *
 * 纯 props-in / callbacks-out：不读 URL、不认识 `useSearchParams`，检索状态整体由容器（`BankPage`，Task 12）
 * 持有并译到地址栏（`bankFilters.ts`）。12 阶段的 `QuestionPicker`（组卷选题）直接复用这个组件——这也是它
 * 不掺 URL 的原因：弹窗里的检索不该改地址栏。
 *
 * 字段対应 docs/rebuild/11 §4.2 的 `BankOverviewParams`：
 * - `type`/`onTypeChange`：题型，`undefined` = 全部。
 * - `sourceId`/`onSourceChange`：来源筛选，值是 `BankSourceDocumentOut.id`（即 `documentId`）。
 * - `answerStatus`/`onAnswerStatusChange`：新增的「是否有答案」筛选，默认全部。
 * - `tags`/`activeTag`/`onTagChange`：知识点标签条，`activeTag` 为 `undefined` 时高亮「全部」。
 * - `activeFilterCount`：由容器按 URL 状态算好传入（本组件不重算），非零时显示「清除 N 项」。
 */
import { ChevronDown, Search, X } from "lucide-react";
import { typeLabels, type QuestionType } from "@jianti/domain";

import type { components } from "@jianti/api-client";

export type BankSourceDocumentOut = components["schemas"]["BankSourceDocumentOut"];
export type BankAnswerStatusFilter = "present" | "missing";

export interface SearchBarProps {
  query: string;
  onQueryChange: (value: string) => void;
  type?: QuestionType;
  onTypeChange: (value: QuestionType | undefined) => void;
  sourceId?: string;
  sources: BankSourceDocumentOut[];
  onSourceChange: (value: string | undefined) => void;
  answerStatus?: BankAnswerStatusFilter;
  onAnswerStatusChange: (value: BankAnswerStatusFilter | undefined) => void;
  tags: string[];
  activeTag?: string;
  onTagChange: (value: string | undefined) => void;
  activeFilterCount: number;
  onClear: () => void;
  /** 追加在 `.bank-toolbar` 后面的类名——题库页的资源管理器布局传 `explorer-toolbar`，弹窗里复用时不传。 */
  className?: string;
}

const ALL_TYPE_VALUE = "__all__";
const ALL_SOURCE_VALUE = "__all__";
const ALL_ANSWER_STATUS_VALUE = "__all__";

/** 「来源」下拉一项的展示文字——年份/地区/教材/学校/考试类型/文档名，缺的段落跳过。 */
function sourceOptionLabel(source: BankSourceDocumentOut): string {
  return [source.year, source.region, source.textbook, source.school, source.examType, source.name]
    .filter(Boolean)
    .join(" · ");
}

export function SearchBar({
  query,
  onQueryChange,
  type,
  onTypeChange,
  sourceId,
  sources,
  onSourceChange,
  answerStatus,
  onAnswerStatusChange,
  tags,
  activeTag,
  onTagChange,
  activeFilterCount,
  onClear,
  className,
}: SearchBarProps) {
  return (
    <section className={className ? `bank-toolbar ${className}` : "bank-toolbar"} aria-label="筛选题目">
      <label className="search-box">
        <Search size={17} />
        <input
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder="搜索题干、答案、知识点或来源"
        />
        {query ? (
          <button type="button" onClick={() => onQueryChange("")} aria-label="清空搜索">
            <X size={14} />
          </button>
        ) : null}
      </label>

      <label className="select-box">
        <span>题型</span>
        <select
          value={type ?? ALL_TYPE_VALUE}
          onChange={(event) => {
            const value = event.target.value;
            onTypeChange(value === ALL_TYPE_VALUE ? undefined : (value as QuestionType));
          }}
        >
          <option value={ALL_TYPE_VALUE}>全部</option>
          {Object.entries(typeLabels).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <ChevronDown size={13} />
      </label>

      <label className="select-box source-select">
        <span>来源</span>
        <select
          value={sourceId ?? ALL_SOURCE_VALUE}
          onChange={(event) => {
            const value = event.target.value;
            onSourceChange(value === ALL_SOURCE_VALUE ? undefined : value);
          }}
        >
          <option value={ALL_SOURCE_VALUE}>全部来源</option>
          {sources.map((source) => (
            <option key={source.id} value={source.id}>
              {sourceOptionLabel(source)}
            </option>
          ))}
        </select>
        <ChevronDown size={13} />
      </label>

      <label className="select-box answer-status-select">
        <span>是否有答案</span>
        <select
          value={answerStatus ?? ALL_ANSWER_STATUS_VALUE}
          onChange={(event) => {
            const value = event.target.value;
            onAnswerStatusChange(value === ALL_ANSWER_STATUS_VALUE ? undefined : (value as BankAnswerStatusFilter));
          }}
        >
          <option value={ALL_ANSWER_STATUS_VALUE}>全部</option>
          <option value="present">有答案</option>
          <option value="missing">无答案</option>
        </select>
        <ChevronDown size={13} />
      </label>

      {activeFilterCount > 0 ? (
        <button className="clear-filter" type="button" onClick={onClear}>
          <X size={13} /> 清除 {activeFilterCount} 项
        </button>
      ) : null}

      {tags.length > 0 ? (
        <div className="tag-filters" aria-label="知识点筛选">
          <button type="button" className={activeTag === undefined ? "active" : ""} onClick={() => onTagChange(undefined)}>
            全部
          </button>
          {tags.map((tag) => (
            <button key={tag} type="button" className={activeTag === tag ? "active" : ""} onClick={() => onTagChange(tag)}>
              #{tag}
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}
