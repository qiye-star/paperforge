/**
 * 题库的检索栏 —— docs/rebuild/11 Task 14、旧 `components/QuestionBank.tsx` 的 `.bank-toolbar` 一节拆出来。
 *
 * 纯 props-in / callbacks-out：不读 URL、不认识 `useSearchParams`，检索状态整体由容器（`BankPage`，Task 12）
 * 持有并译到地址栏（`bankFilters.ts`）。12 阶段的 `QuestionPicker`（组卷选题）直接复用这个组件——这也是它
 * 不掺 URL 的原因：弹窗里的检索不该改地址栏。
 *
 * 09c §7.4：吸顶磨砂（`.glass-bar`）；四个 `Select`（pill）替代原生下拉——题型（类别色点）、来源（可搜索，
 * 选项副标题「年份 · 地区 · 教材 · 学校 · 考试类型」）、年级（带数量，「未设置年级」在分隔线下）、答案；
 * 在页面上按 `/` 聚焦搜索框（输入框里不拦）；知识点胶囊去掉「#」。
 *
 * 字段対应 docs/rebuild/11 §4.2 的 `BankOverviewParams`：
 * - `type`/`onTypeChange`：题型，`undefined` = 全部。
 * - `sourceId`/`onSourceChange`：来源筛选，值是 `BankSourceDocumentOut.id`（即 `documentId`）。
 * - `grade`/`grades`/`onGradeChange`：年级（09c §7.5），可取 `UNSET`；没传 `onGradeChange` 时不渲染年级下拉
 *   （组卷选题复用时）。
 * - `answerStatus`/`onAnswerStatusChange`：「答案」筛选，默认全部。
 * - `tags`/`activeTag`/`onTagChange`：知识点标签条，`activeTag` 为 `undefined` 时高亮「全部」。
 * - `scope`/`onScopeChange`：题库范围（14 D4，「全部 / 我的 / 校本 / 公共」分段控件，`undefined` = 全部）；没传
 *   `onScopeChange` 时不渲染（组卷选题复用时）。范围是位置不是筛选，不计入 `activeFilterCount`。
 * - `activeFilterCount`：由容器按 URL 状态算好传入（本组件不重算），非零时显示「清除 N 项」。
 */
import { useEffect, useRef } from "react";
import { Search, X } from "lucide-react";
import { typeLabels, type QuestionType } from "@jianti/domain";
import { SegmentedControl, Select, hueVar, questionTypeHue, type SelectOption } from "@jianti/ui";

import type { components } from "@jianti/api-client";

import { UNSET, type BankRange } from "./bankFilters";
import type { FacetCount } from "./FolderTree";

export type BankSourceDocumentOut = components["schemas"]["BankSourceDocumentOut"];
export type BankAnswerStatusFilter = "present" | "missing";

export interface SearchBarProps {
  scope?: BankRange;
  onScopeChange?: (value: BankRange | undefined) => void;
  query: string;
  onQueryChange: (value: string) => void;
  type?: QuestionType;
  onTypeChange: (value: QuestionType | undefined) => void;
  sourceId?: string;
  sources: BankSourceDocumentOut[];
  onSourceChange: (value: string | undefined) => void;
  grade?: string;
  grades?: FacetCount[];
  onGradeChange?: (value: string | undefined) => void;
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

const ALL = "__all__";

/** 范围分段控件的取值（`all` = 不带 `scope` 参数）；文案见 14 D4。 */
type RangeValue = BankRange | "all";
const RANGE_OPTIONS = [
  { value: "all", label: "全部" },
  { value: "mine", label: "我的" },
  { value: "school", label: "校本" },
  { value: "public", label: "公共" },
] as const satisfies readonly { value: RangeValue; label: string }[];

/** 「来源」选项的副标题——年份/地区/教材/学校/考试类型，缺的段落跳过（文档名是主标题）。 */
function sourceOptionSub(source: BankSourceDocumentOut): string {
  return [source.year, source.region, source.textbook, source.school, source.examType].filter(Boolean).join(" · ");
}

/**
 * 「来源」选项：同名文档（如三份「2021答案.pdf」）在名字后按服务端顺序补「（1）」「（2）」…，
 * 否则列表里分不出来；契约里没有上传日期可用，只能靠顺序。名字唯一的不加序号。
 */
function sourceOptions(sources: BankSourceDocumentOut[]): SelectOption[] {
  const total = new Map<string, number>();
  for (const source of sources) total.set(source.name, (total.get(source.name) ?? 0) + 1);
  const seen = new Map<string, number>();
  return sources.map((source) => {
    const ordinal = (seen.get(source.name) ?? 0) + 1;
    seen.set(source.name, ordinal);
    const label = (total.get(source.name) ?? 0) > 1 ? `${source.name}（${ordinal}）` : source.name;
    return { value: source.id, label, sub: sourceOptionSub(source) || undefined };
  });
}

/** 年级选项：有值的按原顺序；「未设置年级」（`value === null`）放最后、上方一条分隔线。 */
function gradeOptions(grades: FacetCount[]): SelectOption[] {
  const named: SelectOption[] = [];
  const unset: SelectOption[] = [];
  for (const facet of grades) {
    if (facet.value === null) {
      unset.push({ value: UNSET, label: "未设置年级", count: facet.count, separatorBefore: true });
    } else {
      named.push({ value: facet.value, label: facet.value, count: facet.count });
    }
  }
  return [...named, ...unset];
}

export function SearchBar({
  scope,
  onScopeChange,
  query,
  onQueryChange,
  type,
  onTypeChange,
  sourceId,
  sources,
  onSourceChange,
  grade,
  grades = [],
  onGradeChange,
  answerStatus,
  onAnswerStatusChange,
  tags,
  activeTag,
  onTagChange,
  activeFilterCount,
  onClear,
  className,
}: SearchBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
      // 编辑面板等模态层开着时筛选条在遮罩下面，不去抢焦点。
      if (document.querySelector('[aria-modal="true"], .ui-sheet-scrim')) return; // 有伙伴面板时编辑面板不标 aria-modal，遮罩还在
      const target = event.target as HTMLElement | null;
      if (target && (target.closest("input, textarea, [contenteditable='true']") || target.isContentEditable)) return;
      event.preventDefault();
      inputRef.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <section className={["bank-toolbar", "glass-bar", className].filter(Boolean).join(" ")} aria-label="筛选题目">
      <div className="tool-row">
        {onScopeChange ? (
          <SegmentedControl<RangeValue>
            id="bank-scope"
            className="bank-scope-seg"
            ariaLabel="题库范围"
            role="radiogroup"
            size="sm"
            value={scope ?? "all"}
            onChange={(value) => onScopeChange(value === "all" ? undefined : value)}
            options={RANGE_OPTIONS}
          />
        ) : null}
        <label className="search-box">
          <Search size={16} aria-hidden="true" />
          <input
            ref={inputRef}
            className="input"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder="搜索题干、答案、知识点或来源"
          />
          {query ? (
            <button type="button" className="ui-icon-btn clear" onClick={() => onQueryChange("")} aria-label="清空搜索">
              <X size={14} />
            </button>
          ) : null}
          <kbd className="kbd" aria-hidden="true">
            /
          </kbd>
        </label>

        <Select
          variant="pill"
          label="题型"
          className="type-select"
          value={type ?? ALL}
          neutralValue={ALL}
          options={[
            { value: ALL, label: "全部" },
            ...Object.entries(typeLabels).map(([value, label]) => ({ value, label, dot: hueVar(questionTypeHue(value)) })),
          ]}
          onChange={(value) => onTypeChange(value === ALL ? undefined : (value as QuestionType))}
        />
        <Select
          variant="pill"
          label="来源"
          className="source-select"
          searchable="搜索来源"
          value={sourceId ?? ALL}
          neutralValue={ALL}
          options={[
            { value: ALL, label: "全部来源" },
            ...sourceOptions(sources),
          ]}
          onChange={(value) => onSourceChange(value === ALL ? undefined : value)}
        />
        {onGradeChange ? (
          <Select
            variant="pill"
            label="年级"
            className="grade-select"
            value={grade ?? ALL}
            neutralValue={ALL}
            options={[{ value: ALL, label: "全部" }, ...gradeOptions(grades)]}
            onChange={(value) => onGradeChange(value === ALL ? undefined : value)}
          />
        ) : null}
        <Select
          variant="pill"
          label="答案"
          className="answer-status-select"
          value={answerStatus ?? ALL}
          neutralValue={ALL}
          options={[
            { value: ALL, label: "全部" },
            { value: "present", label: "有答案" },
            { value: "missing", label: "无答案" },
          ]}
          onChange={(value) => onAnswerStatusChange(value === ALL ? undefined : (value as BankAnswerStatusFilter))}
        />

        {activeFilterCount > 0 ? (
          <button className="clear-filter linkish" type="button" onClick={onClear}>
            清除 {activeFilterCount} 项
          </button>
        ) : null}
      </div>

      {tags.length > 0 ? (
        <div className="tag-filters chips" aria-label="知识点筛选">
          <button
            type="button"
            className={activeTag === undefined ? "chip active" : "chip"}
            aria-pressed={activeTag === undefined}
            onClick={() => onTagChange(undefined)}
          >
            全部
          </button>
          {tags.map((tag) => (
            <button
              key={tag}
              type="button"
              className={activeTag === tag ? "chip active" : "chip"}
              aria-pressed={activeTag === tag}
              onClick={() => onTagChange(tag)}
            >
              {tag}
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}
