/**
 * `/public-bank` 平台公共题库（docs/plan/14 Wave D · D1/D5，docs/rebuild/14 §4.1；仅平台运营）。
 *
 * - 「待采纳」：跨学校的校本共享池（服务端给出来源学校，仅在这个页签展示），多选后「采纳」一次最多 50 道，
 *   逐题结果汇总为 成功 / 已采纳 / 失败（失败带中文原因）。点行（或聚焦后回车）开详情面板：题目内容 + 来源追溯，面板里可直接采纳。
 * - 「公共题库」：平台公共题，公共 / 已下架两种状态与引用数；点行开详情面板（修正、来源追溯、被引用清单）；下架前确认，重新上架直接生效。
 * 公共题被试卷与作业引用，所以没有删除，只有下架。权限由服务端逐端点校验，这里只做展示与流程。
 */
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { ArrowDownToLine, ArrowUpFromLine, BookMarked, Search, X } from "lucide-react";

import { educationStages, subjects, typeLabels } from "@jianti/domain";
import {
  usePlatformTenantOptions,
  usePublicQuestions,
  useAdoptPublicQuestions,
  useRepublishPublicQuestion,
  useSchoolQuestionPool,
  useTakedownPublicQuestion,
  type AdoptResponse,
  type PublicQuestion,
  type SchoolPoolItem,
  type SchoolPoolQuestionDetail,
} from "@jianti/api-client";
import {
  Checkbox,
  ConfirmDialog,
  DataTable,
  FloatingBar,
  MathText,
  PageHeader,
  Pager,
  SegmentedControl,
  Select,
  useToast,
  hueClass,
  questionTypeHue,
  type DataTableColumn,
  type SelectOption,
} from "@jianti/ui";

import { sharedTimeText } from "./bankModel";
import {
  ADOPT_LIMIT,
  POOL_PAGE_SIZE,
  adoptSummaryText,
  describeAdoptFailure,
  describeAdoptRequestError,
  describeStatusError,
  summarizeAdopt,
} from "./publicBankModel";
import { PublicQuestionSheet } from "./PublicQuestionSheet";
import { SchoolPoolQuestionSheet } from "./SchoolPoolQuestionSheet";
import "./publicBank.css";

type Tab = "pool" | "library";

const TABS = [
  { value: "pool" as const, label: "待采纳" },
  { value: "library" as const, label: "公共题库" },
];

const STAGE_OPTIONS: SelectOption[] = [
  { value: "", label: "全部学段" },
  ...educationStages.map((stage) => ({ value: stage.value as string, label: stage.label as string })),
];
const SUBJECT_OPTIONS: SelectOption[] = [{ value: "", label: "全部学科" }, ...subjects.map((name) => ({ value: name as string, label: name as string }))];
const ADOPTED_OPTIONS: SelectOption[] = [
  { value: "false", label: "未采纳" },
  { value: "true", label: "已采纳" },
  { value: "", label: "全部" },
];
const STATUS_OPTIONS: SelectOption[] = [
  { value: "public", label: "公共" },
  { value: "taken_down", label: "已下架" },
];

type Stage = "primary" | "middle" | "high";

function typeLabel(type: string): string {
  return (typeLabels as Record<string, string>)[type] ?? type;
}

function adoptedParam(value: string): boolean | undefined {
  return value === "" ? undefined : value === "true";
}

interface AdoptReport {
  result: AdoptResponse;
  /** 采纳时选中的题（用来给失败行显示题号 / 学校 / 题干）。 */
  snapshot: ReadonlyMap<string, SchoolPoolItem>;
}

function AdoptReportPanel({ report, onDismiss }: { report: AdoptReport; onDismiss: () => void }) {
  const summary = summarizeAdopt(report.result);
  return (
    <section className="public-bank-report" role="status" aria-label="采纳结果" data-adopt-report>
      <div className="public-bank-report-head">
        <strong>{adoptSummaryText(summary)}</strong>
        <button type="button" className="btn btn-small btn-ghost" onClick={onDismiss} aria-label="收起采纳结果">
          <X size={13} aria-hidden="true" />
        </button>
      </div>
      <ul className="public-bank-report-counts">
        <li data-adopt-count="adopted">成功 <b>{summary.adopted}</b></li>
        <li data-adopt-count="already">已采纳 <b>{summary.alreadyAdopted}</b></li>
        <li data-adopt-count="failed">失败 <b>{summary.failed}</b></li>
      </ul>
      {summary.failures.length > 0 ? (
        <ul className="public-bank-failures" aria-label="采纳失败的题目">
          {summary.failures.map((item) => {
            const source = report.snapshot.get(item.sourceQuestionId);
            return (
              <li key={item.sourceQuestionId} data-adopt-failure={item.sourceQuestionId}>
                <span className="public-bank-failure-what">
                  {source ? `${source.tenantName} · 第 ${source.number} 题` : "题目"}
                  {source ? <em>{source.stemPreview}</em> : null}
                </span>
                <span className="public-bank-failure-why">{describeAdoptFailure(item.errorCode)}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

function PoolTab({ onError }: { onError: (message: string | null) => void }) {
  const toast = useToast();
  const [tenantId, setTenantId] = useState("");
  const [subject, setSubject] = useState("");
  const [stage, setStage] = useState("");
  const [adopted, setAdopted] = useState("false");
  const [searchText, setSearchText] = useState("");
  const [keyword, setKeyword] = useState("");
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<ReadonlyMap<string, SchoolPoolItem>>(new Map());
  const [report, setReport] = useState<AdoptReport | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);

  const tenantsQuery = usePlatformTenantOptions();
  const adopt = useAdoptPublicQuestions();
  const query = useSchoolQuestionPool({
    page,
    pageSize: POOL_PAGE_SIZE,
    ...(tenantId ? { tenantId } : {}),
    ...(keyword ? { q: keyword } : {}),
    ...(subject ? { subject } : {}),
    ...(stage ? { stage: stage as Stage } : {}),
    ...(adoptedParam(adopted) !== undefined ? { adopted: adoptedParam(adopted) as boolean } : {}),
  });

  const rows = useMemo(() => query.data?.items ?? [], [query.data]);
  const pagination = query.data?.pagination;
  const selectable = useMemo(() => rows.filter((row) => row.adoptedQuestionId === null), [rows]);
  const filtered = tenantId !== "" || subject !== "" || stage !== "" || keyword !== "" || adopted !== "false";
  const overLimit = selected.size >= ADOPT_LIMIT;

  const tenantOptions: SelectOption[] = useMemo(
    () => [{ value: "", label: "全部学校" }, ...(tenantsQuery.data ?? []).map((tenant) => ({ value: tenant.id, label: tenant.name }))],
    [tenantsQuery.data],
  );

  useEffect(() => {
    if (pagination && pagination.pageCount > 0 && page > pagination.pageCount) setPage(pagination.pageCount);
  }, [pagination, page]);

  function changeFilter(apply: () => void) {
    apply();
    setPage(1);
  }

  function submitSearch(event: FormEvent) {
    event.preventDefault();
    changeFilter(() => setKeyword(searchText.trim()));
  }

  function toggle(item: SchoolPoolItem) {
    setSelected((current) => {
      const next = new Map(current);
      if (next.has(item.id)) next.delete(item.id);
      else if (next.size < ADOPT_LIMIT) next.set(item.id, item);
      return next;
    });
  }

  function togglePage(on: boolean) {
    setSelected((current) => {
      const next = new Map(current);
      for (const row of selectable) {
        if (!on) next.delete(row.id);
        else if (next.size < ADOPT_LIMIT) next.set(row.id, row);
      }
      return next;
    });
  }

  const pageSelected = selectable.filter((row) => selected.has(row.id)).length;
  const headState: boolean | "mixed" = selectable.length === 0 || pageSelected === 0 ? false : pageSelected === selectable.length ? true : "mixed";

  /** 采纳一批题（勾选的、或详情面板里的这一道）；整体失败时返回 null，错误已交给页面提示条。 */
  async function runAdopt(snapshot: ReadonlyMap<string, SchoolPoolItem>): Promise<AdoptResponse | null> {
    const ids = [...snapshot.keys()];
    if (ids.length === 0) return null;
    onError(null);
    try {
      const result = await adopt.mutateAsync({ questionIds: ids });
      setReport({ result, snapshot });
      // 成功与已采纳的从选择里去掉；失败的保留，方便修完再试。
      const failedIds = new Set(result.results.filter((item) => item.status === "failed").map((item) => item.sourceQuestionId));
      setSelected((current) => new Map([...current].filter(([id]) => !snapshot.has(id) || failedIds.has(id))));
      if (result.failed === 0) toast({ kind: "done", text: adoptSummaryText(summarizeAdopt(result)) });
      return result;
    } catch (err) {
      onError(describeAdoptRequestError(err));
      return null;
    }
  }

  async function submitAdopt() {
    await runAdopt(new Map(selected));
  }

  async function adoptFromDetail(detail: SchoolPoolQuestionDetail) {
    const item: SchoolPoolItem = rows.find((row) => row.id === detail.id) ?? {
      id: detail.id,
      adoptedQuestionId: detail.adoptedQuestionId,
      answerStatus: detail.answerStatus,
      grade: detail.grade,
      number: detail.number,
      sharedAt: new Date().toISOString(),
      sourceLabel: null,
      stemPreview: detail.stem.slice(0, 80),
      subject: detail.subject,
      tenantId: detail.tenantId,
      tenantName: detail.tenantName,
      type: detail.type,
    };
    const result = await runAdopt(new Map([[detail.id, item]]));
    // 成功（或之前已采纳）就收起面板；有失败留在面板里，失败原因在页面顶部的结果里。
    if (result && result.failed === 0) setDetailId(null);
  }

  const columns: DataTableColumn<SchoolPoolItem>[] = [
    {
      key: "select",
      width: "44px",
      header: (
        <Checkbox ariaLabel="选择本页全部待采纳题" checked={headState} disabled={selectable.length === 0} onChange={(next) => togglePage(next)} />
      ),
      render: (row) =>
        row.adoptedQuestionId === null ? (
          <Checkbox
            ariaLabel={`选择 ${row.tenantName} 第 ${row.number} 题`}
            checked={selected.has(row.id)}
            disabled={!selected.has(row.id) && overLimit}
            onChange={() => toggle(row)}
          />
        ) : null,
    },
    {
      key: "stem",
      header: "题干",
      render: (row) => (
        <span className="public-bank-stem-cell">
          <span className="public-bank-stem" data-pool-question={row.id}>
            <MathText text={row.stemPreview} />
          </span>
          {row.sourceLabel ? <small className="public-bank-source">{row.sourceLabel}</small> : null}
        </span>
      ),
    },
    { key: "school", header: "来源学校", nowrap: true, render: (row) => row.tenantName },
    {
      key: "type",
      header: "题型",
      nowrap: true,
      render: (row) => <span className={`pill ${hueClass(questionTypeHue(row.type))}`}>{typeLabel(row.type)}</span>,
    },
    { key: "subject", header: "学科 · 年级", nowrap: true, render: (row) => [row.subject, row.grade].filter(Boolean).join(" · ") || "—" },
    { key: "shared", header: "共享时间", nowrap: true, render: (row) => sharedTimeText(row.sharedAt) },
    {
      key: "state",
      header: "状态",
      nowrap: true,
      render: (row) => (row.adoptedQuestionId ? <span className="pill green">已采纳</span> : <span className="pill gray">待采纳</span>),
    },
  ];

  const emptyState = filtered
    ? { title: "没有符合条件的校本共享题", description: "换个学校、学科或关键词，或把「未采纳」改成「全部」试试。" }
    : { title: "没有待采纳的校本共享题", description: "学校教师把题目共享到校本库、且已审核入库后，会出现在这里。" };

  return (
    <>
      {report ? <AdoptReportPanel report={report} onDismiss={() => setReport(null)} /> : null}

      <div className="public-bank-filters" role="search">
        <form className="public-bank-search" onSubmit={submitSearch}>
          <Search size={14} aria-hidden="true" />
          <input aria-label="搜索待采纳题" placeholder="题干关键词" value={searchText} onChange={(event) => setSearchText(event.target.value)} />
          <button type="submit" className="btn btn-small">
            搜索
          </button>
        </form>
        <Select variant="sm" ariaLabel="按学校筛选" value={tenantId} options={tenantOptions} searchable="搜索学校" onChange={(value) => changeFilter(() => setTenantId(value))} />
        <Select variant="sm" ariaLabel="按学科筛选" value={subject} options={SUBJECT_OPTIONS} onChange={(value) => changeFilter(() => setSubject(value))} />
        <Select variant="sm" ariaLabel="按学段筛选" value={stage} options={STAGE_OPTIONS} onChange={(value) => changeFilter(() => setStage(value))} />
        <Select variant="sm" ariaLabel="按采纳状态筛选" value={adopted} options={ADOPTED_OPTIONS} onChange={(value) => changeFilter(() => setAdopted(value))} />
        <span className="public-bank-count">{pagination ? `共 ${pagination.total} 道题` : ""}</span>
      </div>

      {query.isError ? (
        <div className="form-error public-bank-error" role="alert">
          <span>待采纳列表读取失败，请检查网络后重试。</span>
          <button type="button" className="btn btn-small" onClick={() => void query.refetch()}>
            重试
          </button>
        </div>
      ) : (
        <>
          <DataTable
            label="待采纳的校本共享题"
            columns={columns}
            rows={rows}
            rowKey={(row) => row.id}
            loading={query.isPending}
            loadingLabel="正在读取校本共享题…"
            stale={query.isPlaceholderData}
            minWidth="840px"
            onRowClick={(row) => setDetailId(row.id)}
            empty={emptyState}
          />
          {pagination && pagination.pageCount > 1 ? (
            <Pager page={page} pageCount={pagination.pageCount} onPageChange={setPage} disabled={query.isPlaceholderData} label="待采纳分页" />
          ) : null}
        </>
      )}

      <SchoolPoolQuestionSheet questionId={detailId} onClose={() => setDetailId(null)} onAdopt={(detail) => void adoptFromDetail(detail)} adopting={adopt.isPending} />

      <FloatingBar open={selected.size > 0} ariaLabel="采纳操作">
        <span className="public-bank-bar-count" data-adopt-count-label>
          已选 {selected.size} 道{overLimit ? `（一次最多 ${ADOPT_LIMIT} 道）` : ""}
        </span>
        <button type="button" className="btn btn-small" onClick={() => setSelected(new Map())}>
          取消选择
        </button>
        <button type="button" className="btn btn-small btn-primary" disabled={adopt.isPending} data-adopt-submit onClick={() => void submitAdopt()}>
          {adopt.isPending ? "采纳中…" : "采纳到公共题库"}
        </button>
      </FloatingBar>
    </>
  );
}

function LibraryTab({ onError }: { onError: (message: string | null) => void }) {
  const toast = useToast();
  const [status, setStatus] = useState<"public" | "taken_down">("public");
  const [subject, setSubject] = useState("");
  const [stage, setStage] = useState("");
  const [searchText, setSearchText] = useState("");
  const [keyword, setKeyword] = useState("");
  const [page, setPage] = useState(1);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [takedownId, setTakedownId] = useState<string | null>(null);

  const takedown = useTakedownPublicQuestion();
  const republish = useRepublishPublicQuestion();
  const query = usePublicQuestions({
    page,
    pageSize: POOL_PAGE_SIZE,
    status,
    ...(keyword ? { q: keyword } : {}),
    ...(subject ? { subject } : {}),
    ...(stage ? { stage: stage as Stage } : {}),
  });

  const rows = useMemo(() => query.data?.items ?? [], [query.data]);
  const pagination = query.data?.pagination;
  const busy = takedown.isPending || republish.isPending;
  const filtered = subject !== "" || stage !== "" || keyword !== "";

  useEffect(() => {
    if (pagination && pagination.pageCount > 0 && page > pagination.pageCount) setPage(pagination.pageCount);
  }, [pagination, page]);

  function changeFilter(apply: () => void) {
    apply();
    setPage(1);
  }

  function submitSearch(event: FormEvent) {
    event.preventDefault();
    changeFilter(() => setKeyword(searchText.trim()));
  }

  async function confirmTakedown() {
    const id = takedownId;
    if (!id) return;
    setTakedownId(null);
    onError(null);
    try {
      await takedown.mutateAsync(id);
      toast({ kind: "done", text: "已下架：新试卷不能再选用，已引用的试卷和作业仍可正常查看和打印" });
    } catch (err) {
      onError(describeStatusError(err));
    }
  }

  async function doRepublish(id: string) {
    onError(null);
    try {
      await republish.mutateAsync(id);
      toast({ kind: "done", text: "已重新上架，教师又可以把它加入新试卷" });
    } catch (err) {
      onError(describeStatusError(err));
    }
  }

  const columns: DataTableColumn<PublicQuestion>[] = [
    {
      key: "stem",
      header: "题干",
      render: (row) => (
        <span className="public-bank-stem-cell">
          <button type="button" className="public-bank-stem public-bank-stem-btn" data-open-public={row.id} onClick={() => setDetailId(row.id)}>
            <MathText text={row.stemPreview} />
          </button>
          {row.sourceLabel ? <small className="public-bank-source">{row.sourceLabel}</small> : null}
        </span>
      ),
    },
    {
      key: "type",
      header: "题型",
      nowrap: true,
      render: (row) => <span className={`pill ${hueClass(questionTypeHue(row.type))}`}>{typeLabel(row.type)}</span>,
    },
    { key: "subject", header: "学科 · 年级", nowrap: true, render: (row) => [row.subject, row.grade].filter(Boolean).join(" · ") || "—" },
    {
      key: "tags",
      header: "标签",
      render: (row) =>
        (row.tags ?? []).length === 0 ? (
          <span className="muted">—</span>
        ) : (
          <span className="public-bank-tags">
            {(row.tags ?? []).map((tag) => (
              <span key={tag.id} className="tag info">
                {tag.name}
              </span>
            ))}
          </span>
        ),
    },
    {
      key: "status",
      header: "状态",
      nowrap: true,
      render: (row) => (row.status === "public" ? <span className="pill green">公共</span> : <span className="pill gray">已下架</span>),
    },
    {
      key: "refs",
      header: "引用",
      nowrap: true,
      render: (row) => (
        <span className="public-bank-refs-cell" data-refs={row.id}>
          试卷 {row.paperItemCount} · 作业 {row.assignmentItemCount}
        </span>
      ),
    },
    {
      key: "actions",
      header: "操作",
      nowrap: true,
      render: (row) => (
        <span className="public-bank-actions">
          <button type="button" className="btn btn-small" onClick={() => setDetailId(row.id)}>
            修正
          </button>
          {row.status === "public" ? (
            <button type="button" className="btn btn-small" disabled={busy} data-takedown={row.id} onClick={() => setTakedownId(row.id)}>
              <ArrowDownToLine size={13} aria-hidden="true" /> 下架
            </button>
          ) : (
            <button type="button" className="btn btn-small" disabled={busy} data-republish={row.id} onClick={() => void doRepublish(row.id)}>
              <ArrowUpFromLine size={13} aria-hidden="true" /> 重新上架
            </button>
          )}
        </span>
      ),
    },
  ];

  return (
    <>
      <p className="public-bank-note" data-no-delete-note>
        公共题不能删除，只能下架：它可能已被各校的试卷和作业引用。修正题目内容后，引用它的试卷会自动使用修正后的版本。
      </p>
      <div className="public-bank-filters" role="search">
        <Select variant="sm" ariaLabel="按状态筛选" value={status} options={STATUS_OPTIONS} onChange={(value) => changeFilter(() => setStatus(value as "public" | "taken_down"))} />
        <form className="public-bank-search" onSubmit={submitSearch}>
          <Search size={14} aria-hidden="true" />
          <input aria-label="搜索公共题" placeholder="题干关键词" value={searchText} onChange={(event) => setSearchText(event.target.value)} />
          <button type="submit" className="btn btn-small">
            搜索
          </button>
        </form>
        <Select variant="sm" ariaLabel="按学科筛选公共题" value={subject} options={SUBJECT_OPTIONS} onChange={(value) => changeFilter(() => setSubject(value))} />
        <Select variant="sm" ariaLabel="按学段筛选公共题" value={stage} options={STAGE_OPTIONS} onChange={(value) => changeFilter(() => setStage(value))} />
        <span className="public-bank-count">{pagination ? `共 ${pagination.total} 道题` : ""}</span>
      </div>

      {query.isError ? (
        <div className="form-error public-bank-error" role="alert">
          <span>公共题列表读取失败，请检查网络后重试。</span>
          <button type="button" className="btn btn-small" onClick={() => void query.refetch()}>
            重试
          </button>
        </div>
      ) : (
        <>
          <DataTable
            label="公共题列表"
            columns={columns}
            rows={rows}
            rowKey={(row) => row.id}
            loading={query.isPending}
            loadingLabel="正在读取公共题…"
            stale={query.isPlaceholderData}
            minWidth="860px"
            onRowClick={(row) => setDetailId(row.id)}
            empty={
              filtered
                ? { title: "没有符合条件的公共题", description: "换个学科或关键词试试。" }
                : status === "public"
                  ? { title: "公共题库还是空的", description: "到「待采纳」页签，把学校共享的好题采纳进来。" }
                  : { title: "没有已下架的公共题" }
            }
          />
          {pagination && pagination.pageCount > 1 ? (
            <Pager page={page} pageCount={pagination.pageCount} onPageChange={setPage} disabled={query.isPlaceholderData} label="公共题分页" />
          ) : null}
        </>
      )}

      <PublicQuestionSheet
        questionId={detailId}
        onClose={() => setDetailId(null)}
        onTakedown={(id) => setTakedownId(id)}
        onRepublish={(id) => void doRepublish(id)}
        busy={busy}
      />

      <ConfirmDialog
        open={takedownId !== null}
        title="下架这道公共题？"
        message="下架后新试卷不能再选用；已被试卷或作业引用的仍可正常查看和打印"
        note="下架不会删除题目，之后可以随时重新上架。"
        confirmLabel="确认下架"
        tone="danger"
        onConfirm={() => void confirmTakedown()}
        onCancel={() => setTakedownId(null)}
      />
    </>
  );
}

export default function PublicBankPage() {
  const [tab, setTab] = useState<Tab>("pool");
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="page-shell public-bank-page">
      <PageHeader
        title="公共题库"
        icon={<BookMarked />}
        summary={<span>把学校共享的好题采纳为平台公共题，所有学校的教师都能引用。引用而不是复制：修正一次，所有引用它的试卷同步受益。</span>}
        actions={
          <SegmentedControl
            id="public-bank-tab"
            ariaLabel="公共题库视图"
            value={tab}
            onChange={(value) => {
              setError(null);
              setTab(value);
            }}
            options={TABS}
          />
        }
      />
      {error ? (
        <p className="form-error public-bank-error" role="alert">
          {error}
        </p>
      ) : null}
      {tab === "pool" ? <PoolTab onError={setError} /> : <LibraryTab onError={setError} />}
    </div>
  );
}
