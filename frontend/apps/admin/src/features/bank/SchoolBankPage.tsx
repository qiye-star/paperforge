/**
 * `/school-bank` 校本题库（docs/plan/14 Wave C · C3，docs/rebuild/14 §3.3；仅学校管理员）。
 *
 * - 「校本题」页签：列表（题干预览与来源 / 题型 / 创建者 / 共享时间 / 标签），教师与关键词筛选，分页；点整行（键盘：题干按钮）开详情侧拉面板（含来源时间线与引用）。
 * - 多选后浮动操作条「下架」：先确认（说明改回私有、不删除、已入卷的题不受影响），再可选填原因，一次 POST。
 * - 「贡献量」页签：每位教师共享 / 入库量的条形列表。
 * 权限由服务端逐端点校验（教师访问 /school/* 得 404）；这里只做展示与流程。
 */
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { ArrowDownToLine, Library, Search, X } from "lucide-react";

import { typeLabels } from "@jianti/domain";
import {
  useSchoolContributions,
  useSchoolQuestions,
  useTakedownSchoolQuestions,
  type SchoolQuestion,
} from "@jianti/api-client";
import {
  Checkbox,
  ConfirmDialog,
  DataTable,
  FloatingBar,
  MathText,
  PageHeader,
  Pager,
  PromptDialog,
  SegmentedControl,
  Select,
  useToast,
  hueClass,
  questionTypeHue,
  type DataTableColumn,
  type SelectOption,
} from "@jianti/ui";

import { contributionBars, describeTakedownError, PAGE_SIZE, selectionState, sharedTimeText, takedownBody, toggleOne, togglePage } from "./bankModel";
import { SchoolLoadError } from "../shared/SchoolLoadError";
import { ContributionsPanel } from "./ContributionsPanel";
import { SchoolQuestionSheet } from "./SchoolQuestionSheet";
import "./bank.css";

type Tab = "questions" | "contributions";

const TABS = [
  { value: "questions" as const, label: "校本题" },
  { value: "contributions" as const, label: "贡献量" },
];

const ALL_TEACHERS = "";

function typeLabel(type: string): string {
  return (typeLabels as Record<string, string>)[type] ?? type;
}

export default function SchoolBankPage() {
  const toast = useToast();
  const [tab, setTab] = useState<Tab>("questions");
  const [teacherId, setTeacherId] = useState(ALL_TEACHERS);
  const [searchText, setSearchText] = useState("");
  const [keyword, setKeyword] = useState("");
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [detailId, setDetailId] = useState<string | null>(null);
  // 下架流程：ids 先进「确认」，确认后进「原因」，原因提交才真正请求。
  const [confirmIds, setConfirmIds] = useState<string[] | null>(null);
  const [reasonIds, setReasonIds] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const questionsQuery = useSchoolQuestions({
    page,
    pageSize: PAGE_SIZE,
    ...(teacherId ? { teacherId } : {}),
    ...(keyword ? { q: keyword } : {}),
  });
  const contributionsQuery = useSchoolContributions();
  const takedown = useTakedownSchoolQuestions();

  const rows = useMemo(() => questionsQuery.data?.items ?? [], [questionsQuery.data]);
  const pagination = questionsQuery.data?.pagination;
  const pageIds = useMemo(() => rows.map((row) => row.id), [rows]);
  const bars = useMemo(() => contributionBars(contributionsQuery.data?.items ?? []), [contributionsQuery.data]);
  const filtered = teacherId !== ALL_TEACHERS || keyword !== "";

  const teacherOptions: SelectOption[] = useMemo(
    () => [
      { value: ALL_TEACHERS, label: "全部教师" },
      ...(contributionsQuery.data?.items ?? []).map((item) => ({ value: item.userId, label: item.displayName })),
    ],
    [contributionsQuery.data],
  );

  // 换页后若当前页已经没有内容（下架了最后一页的全部题），回到最后一页。
  useEffect(() => {
    if (pagination && pagination.pageCount > 0 && page > pagination.pageCount) setPage(pagination.pageCount);
  }, [pagination, page]);

  function changeFilter(apply: () => void) {
    apply();
    setPage(1);
    setSelected(new Set());
  }

  function submitSearch(event: FormEvent) {
    event.preventDefault();
    changeFilter(() => setKeyword(searchText.trim()));
  }

  function startTakedown(ids: string[]) {
    if (ids.length === 0) return;
    setError(null);
    setConfirmIds(ids);
  }

  async function submitTakedown(reason: string) {
    const ids = reasonIds;
    if (!ids) return;
    setReasonIds(null);
    try {
      const result = await takedown.mutateAsync(takedownBody(ids, reason));
      setSelected((current) => {
        const next = new Set(current);
        for (const id of ids) next.delete(id);
        return next;
      });
      setDetailId((current) => (current !== null && ids.includes(current) ? null : current));
      toast({ kind: "done", text: `已下架 ${result.takenDown} 道题，已改回教师私有` });
    } catch (err) {
      setError(describeTakedownError(err));
      void questionsQuery.refetch();
    }
  }

  const columns: DataTableColumn<SchoolQuestion>[] = [
    {
      key: "select",
      width: "44px",
      header: (
        <Checkbox
          ariaLabel="选择本页全部题目"
          checked={selectionState(pageIds, selected)}
          onChange={(next) => setSelected((current) => togglePage(pageIds, current, next))}
        />
      ),
      render: (row) => (
        // 勾选不能冒泡成「打开详情」。
        <span onClick={(event) => event.stopPropagation()}>
          <Checkbox
            ariaLabel={`选择第 ${row.number} 题`}
            checked={selected.has(row.id)}
            onChange={() => setSelected((current) => toggleOne(current, row.id))}
          />
        </span>
      ),
    },
    {
      key: "stem",
      header: "题干",
      render: (row) => (
        <>
          <button type="button" className="school-bank-stem" data-open-question={row.id} onClick={() => setDetailId(row.id)}>
            <MathText text={row.stemPreview} />
          </button>
          {row.sourceLabel ? <span className="school-bank-source">{row.sourceLabel}</span> : null}
        </>
      ),
    },
    {
      key: "type",
      header: "题型",
      nowrap: true,
      render: (row) => <span className={`pill ${hueClass(questionTypeHue(row.type))}`}>{typeLabel(row.type)}</span>,
    },
    { key: "creator", header: "创建者", nowrap: true, render: (row) => row.creatorName ?? "—" },
    { key: "shared", header: "共享时间", nowrap: true, render: (row) => sharedTimeText(row.sharedAt) },
    {
      key: "tags",
      header: "标签",
      render: (row) =>
        (row.tags ?? []).length === 0 ? (
          <span className="muted">—</span>
        ) : (
          <span className="school-bank-tags">
            {(row.tags ?? []).map((tag) => (
              <span key={tag.id} className="tag info">
                {tag.name}
              </span>
            ))}
          </span>
        ),
    },
  ];

  const emptyState = filtered
    ? { title: "没有符合条件的校本题", description: "换一位教师或换个关键词试试。" }
    : {
        title: "校本库还没有题目",
        description: "教师在自己的题库里，把入库的题目「共享到校本库」后，会出现在这里；你可以在这里查看、下架。",
      };

  return (
    <div className="page-shell school-bank-page">
      <PageHeader
        title="校本题库"
        icon={<Library />}
        summary={
          <span>
            全校教师共享的题目。下架只是把题目改回教师私有，不会删除；已经被编入试卷或作业的题不受影响。
          </span>
        }
        actions={
          <SegmentedControl id="school-bank-tab" ariaLabel="校本题库视图" value={tab} onChange={setTab} options={TABS} />
        }
      />

      {error ? (
        <p className="form-error school-bank-error" role="alert">
          {error}
        </p>
      ) : null}

      {tab === "contributions" ? (
        <ContributionsPanel
          loading={contributionsQuery.isPending}
          error={contributionsQuery.isError}
          onRetry={() => void contributionsQuery.refetch()}
          bars={bars}
        />
      ) : (
        <>
          <div className="school-bank-filters" role="search">
            <form className="school-bank-search" onSubmit={submitSearch}>
              <Search size={14} aria-hidden="true" />
              <input aria-label="搜索校本题" placeholder="题干关键词" value={searchText} onChange={(event) => setSearchText(event.target.value)} />
              <button type="submit" className="btn btn-small">
                搜索
              </button>
            </form>
            <Select
              variant="sm"
              ariaLabel="按教师筛选"
              value={teacherId}
              options={teacherOptions}
              searchable="搜索教师"
              onChange={(value) => changeFilter(() => setTeacherId(value))}
            />
            {filtered ? (
              <button
                type="button"
                className="btn btn-small btn-ghost"
                onClick={() =>
                  changeFilter(() => {
                    setTeacherId(ALL_TEACHERS);
                    setKeyword("");
                    setSearchText("");
                  })
                }
              >
                <X size={13} aria-hidden="true" /> 清除筛选
              </button>
            ) : null}
            <span className="school-bank-count">{pagination ? `共 ${pagination.total} 道题` : ""}</span>
          </div>

          {questionsQuery.isError ? (
            <SchoolLoadError title="校本题列表读取失败" onRetry={() => void questionsQuery.refetch()} />
          ) : (
            <>
              <DataTable
                label="校本题列表"
                columns={columns}
                rows={rows}
                rowKey={(row) => row.id}
                loading={questionsQuery.isPending}
                loadingLabel="正在读取校本题…"
                stale={questionsQuery.isPlaceholderData}
                minWidth="760px"
                onRowClick={(row) => setDetailId(row.id)}
                empty={emptyState}
              />
              {pagination && pagination.pageCount > 1 ? (
                <Pager
                  page={page}
                  pageCount={pagination.pageCount}
                  onPageChange={setPage}
                  disabled={questionsQuery.isPlaceholderData}
                  label="校本题分页"
                />
              ) : null}
            </>
          )}
        </>
      )}

      <FloatingBar open={tab === "questions" && selected.size > 0} ariaLabel="校本题批量操作">
        <span className="school-bank-bar-count">已选 {selected.size} 道</span>
        <button type="button" className="btn btn-small" onClick={() => setSelected(new Set())}>
          取消选择
        </button>
        <button
          type="button"
          className="btn btn-small btn-primary"
          disabled={takedown.isPending}
          onClick={() => startTakedown([...selected])}
        >
          <ArrowDownToLine size={13} aria-hidden="true" /> 下架
        </button>
      </FloatingBar>

      <SchoolQuestionSheet
        questionId={detailId}
        onClose={() => setDetailId(null)}
        onTakedown={(id) => startTakedown([id])}
        takedownDisabled={takedown.isPending}
      />

      <ConfirmDialog
        open={confirmIds !== null}
        title={`下架 ${confirmIds?.length ?? 0} 道校本题？`}
        message="下架后，这些题会改回教师私有：其他老师在校本库里不再能看到、也不能再选用它们。题目本身不会被删除，创建者仍可在自己的题库里使用。"
        note="已经被编入试卷、布置进作业的题不受影响，原试卷与作业照常打开、打印。之后创建者可以重新共享。"
        confirmLabel="继续下架"
        tone="danger"
        onConfirm={() => {
          setReasonIds(confirmIds);
          setConfirmIds(null);
        }}
        onCancel={() => setConfirmIds(null)}
      />

      <PromptDialog
        open={reasonIds !== null}
        title="填写下架原因（选填）"
        label="下架原因"
        placeholder="例如：题干有误、答案存疑"
        maxLength={200}
        required={false}
        confirmLabel="确认下架"
        onSubmit={(value) => void submitTakedown(value)}
        onCancel={() => setReasonIds(null)}
      />
    </div>
  );
}
