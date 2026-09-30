/**
 * 组卷左栏「从题库添加」（Task 12，R17，照 J-Builder 左栏；画板的「选题篮」页签不做——选题篮是题库页的内存状态，
 * 已经经 `?ids=` 交接进来）。
 *
 * 复用题库页的 `SearchBar`（纯 props，不碰地址栏——弹窗 / 侧栏里的检索不该改 URL）与 `useBankOverview`，但教学范围取
 * **试卷自己的**学科 / 学段（`toBankFilters(本地状态, { subject: settings.subject, stage: settings.stage })`）。
 * 关键词 220ms 防抖（`useDebouncedValue`，被取代的请求由 React Query 取消）；筛选一变回到第 1 页。
 */
import { useState } from "react";
import { formatQuestionSource, stageLabel, typeLabels, type EducationStage, type QuestionType } from "@jianti/domain";

import { useBankOverview, type BankQuestion } from "@jianti/api-client";

import {
  OriginBadge,
  SearchBar,
  stripLeadingQuestionNumber,
  toBankFilters,
  useDebouncedValue,
  type BankAnswerStatusFilter,
} from "../bank";

const SEARCH_DEBOUNCE_MS = 220;

export interface QuestionPickerProps {
  subject: string;
  stage: EducationStage;
  inPaperIds: ReadonlySet<string>;
  onAdd: (question: BankQuestion) => void;
}

type PickerFilters = {
  q: string;
  type?: QuestionType;
  tag?: string;
  documentId?: string;
  answerStatus?: BankAnswerStatusFilter;
};

function PickRow({ question, inPaper, onAdd }: { question: BankQuestion; inPaper: boolean; onAdd: () => void }) {
  const main = question.sources?.[0];
  const source = main ? formatQuestionSource(main).title : "";
  const tags = (question.tags ?? []).map((tag) => tag.name).join(" · ");
  return (
    <li className="pb-pick" data-question-id={question.id}>
      <div className="pb-pick-meta">
        <span className="pb-tag">{typeLabels[question.type]}</span>
        <OriginBadge visibility={question.visibility} />
        {source ? <span className="pb-pick-source">{source}</span> : null}
      </div>
      <p className="pb-pick-stem">{stripLeadingQuestionNumber(question.stem)}</p>
      <div className="pb-pick-foot">
        <span className="pb-hint">{tags}</span>
        <span className="pb-pick-actions">
          {question.material ? <span className="pb-tag pb-tag-soft">阅读材料</span> : null}
          {inPaper ? (
            <span className="pb-hint">已在试卷中</span>
          ) : (
            <button type="button" className="btn pb-btn-xs" onClick={onAdd}>
              加入试卷
            </button>
          )}
        </span>
      </div>
    </li>
  );
}

export function QuestionPicker({ subject, stage, inPaperIds, onAdd }: QuestionPickerProps) {
  const [queryInput, setQueryInput] = useState("");
  const debouncedQuery = useDebouncedValue(queryInput, SEARCH_DEBOUNCE_MS);
  const [filters, setFilters] = useState<Omit<PickerFilters, "q">>({});
  const base: PickerFilters = { q: debouncedQuery, ...filters };
  // 翻页只对当前这组筛选有效：筛选（含防抖后的关键词、试卷学科学段）一变，页码回到 1。
  const baseKey = JSON.stringify([base, subject, stage]);
  const [paging, setPaging] = useState({ key: baseKey, page: 1 });
  const page = paging.key === baseKey ? paging.page : 1;

  const overview = useBankOverview(toBankFilters({ ...base, page, view: "list" }, { subject, stage }));
  const data = overview.data;
  const items = data?.items ?? [];
  const pageCount = data?.pagination.pageCount ?? 0;

  const activeFilterCount = [queryInput.trim(), filters.type, filters.tag, filters.documentId, filters.answerStatus].filter(
    Boolean,
  ).length;

  function patch(next: Partial<Omit<PickerFilters, "q">>) {
    setFilters((current) => ({ ...current, ...next }));
  }

  return (
    <section className="pb-card pb-picker" aria-label="选题">
      <div className="pb-card-head">
        <b>从题库添加</b>
        <span className="pb-tag pb-tag-primary">
          {stageLabel(stage)} · {subject}
        </span>
      </div>
      <SearchBar
        className="pb-picker-toolbar"
        query={queryInput}
        onQueryChange={setQueryInput}
        type={filters.type}
        onTypeChange={(type) => patch({ type })}
        sourceId={filters.documentId}
        sources={data?.sources ?? []}
        onSourceChange={(documentId) => patch({ documentId })}
        answerStatus={filters.answerStatus}
        onAnswerStatusChange={(answerStatus) => patch({ answerStatus })}
        tags={data?.tags ?? []}
        activeTag={filters.tag}
        onTagChange={(tag) => patch({ tag })}
        activeFilterCount={activeFilterCount}
        onClear={() => {
          setQueryInput("");
          setFilters({});
        }}
      />
      <div className="pb-card-scroll">
        {overview.isError && !data ? (
          <div className="pb-empty">
            题库加载失败。
            <button type="button" className="btn pb-btn-xs" onClick={() => void overview.refetch()}>
              重试
            </button>
          </div>
        ) : null}
        {data && items.length === 0 ? <p className="pb-empty">没有符合条件的题目。</p> : null}
        {!data && !overview.isError ? <p className="pb-empty">正在载入题库…</p> : null}
        <ul className="pb-pick-list">
          {items.map((question) => (
            <PickRow
              key={question.id}
              question={question}
              inPaper={inPaperIds.has(question.id)}
              onAdd={() => onAdd(question)}
            />
          ))}
        </ul>
      </div>
      {pageCount > 1 ? (
        <div className="pb-pager">
          <button
            type="button"
            className="btn pb-btn-xs"
            disabled={page <= 1}
            onClick={() => setPaging({ key: baseKey, page: page - 1 })}
          >
            上一页
          </button>
          <span className="pb-hint">
            第 {page} / {pageCount} 页
          </span>
          <button
            type="button"
            className="btn pb-btn-xs"
            disabled={page >= pageCount}
            onClick={() => setPaging({ key: baseKey, page: page + 1 })}
          >
            下一页
          </button>
        </div>
      ) : null}
    </section>
  );
}
