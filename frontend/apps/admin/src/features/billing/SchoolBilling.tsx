import { useMemo, useState } from "react";
import { ChartColumn, CircleDollarSign, Coins, FileText, RefreshCw } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";

import { qk, useUsageRecords, useUsageSummary, type UsageProfileSummary, type UsageRecord } from "@jianti/api-client";
import { DataTable, PageHeader, Pager, type DataTableColumn } from "@jianti/ui";

import { BillingMetrics, type BillingMetric } from "./BillingMetrics";
import { QueryErrorBar } from "../../components/QueryErrorBar";
import { DELETED_MODEL_LABEL, modelLabel } from "./billingRows";
import { CostCell } from "./CostCell";
import { beijingMonth, compactNumber, exactNumber, monthLabel, money, purposeLabel, recordTime } from "./format";
import { MonthStepper } from "./MonthStepper";
import "./billing.css";

const RECORDS_PAGE_SIZE = 20;

const MODEL_COLUMNS: ReadonlyArray<DataTableColumn<UsageProfileSummary>> = [
  {
    key: "model",
    header: "模型",
    render: (item) => {
      const label = modelLabel(item);
      return (
        <div className="billing-model">
          <span className={item.deleted ? "billing-model-deleted" : undefined}>{label.name}</span>
          <small>{label.sub}</small>
        </div>
      );
    },
  },
  { key: "calls", header: "调用次数", align: "numeric", render: (item) => exactNumber(item.callCount) },
  { key: "input", header: "输入 Token", align: "numeric", render: (item) => exactNumber(item.inputTokens) },
  { key: "output", header: "输出 Token", align: "numeric", render: (item) => exactNumber(item.outputTokens) },
  { key: "pages", header: "页数", align: "numeric", render: (item) => exactNumber(item.processedPages) },
  { key: "cost", header: "费用（CNY）", align: "numeric", render: (item) => <CostCell costCny={item.costCny} /> },
];

const RECORD_COLUMNS: ReadonlyArray<DataTableColumn<UsageRecord>> = [
  { key: "time", header: "时间", nowrap: true, render: (record) => recordTime(record.createdAt) },
  { key: "teacher", header: "教师", render: (record) => record.userDisplayName ?? "—" },
  { key: "purpose", header: "用途", render: (record) => purposeLabel(record.purpose) },
  {
    key: "model",
    header: "模型",
    render: (record) => (
      <div className="billing-model">
        <span>{record.profileDisplayName ?? DELETED_MODEL_LABEL}</span>
        <small>{`${record.provider}:${record.model}`}</small>
      </div>
    ),
  },
  { key: "input", header: "输入 Token", align: "numeric", render: (record) => exactNumber(record.inputTokens) },
  { key: "output", header: "输出 Token", align: "numeric", render: (record) => exactNumber(record.outputTokens) },
  { key: "cost", header: "费用（CNY）", align: "numeric", render: (record) => <CostCell costCny={record.costCny} /> },
];

function Records({ month }: { month: string }) {
  const [page, setPage] = useState(1);
  const query = useUsageRecords({ page, pageSize: RECORDS_PAGE_SIZE, month });
  const pagination = query.data?.pagination;
  return (
    <section className="card billing-section" aria-labelledby="billing-records-heading">
      <div className="billing-section-head">
        <h2 id="billing-records-heading">调用明细</h2>
        <p>
          {monthLabel(month)}
          {pagination ? ` · 共 ${exactNumber(pagination.total)} 次调用` : ""}
        </p>
      </div>
      {query.isError ? (
        <QueryErrorBar error={query.error} what="调用明细" onRetry={() => void query.refetch()} />
      ) : (
        <>
          <DataTable
            label="调用明细"
            columns={RECORD_COLUMNS}
            rows={query.data?.items ?? []}
            rowKey={(record) => record.id}
            loading={query.isPending}
            stale={query.isPlaceholderData}
            minWidth="720px"
            empty={{ title: "没有调用记录" }}
          />
          {pagination && pagination.pageCount > 1 ? (
            <Pager page={page} pageCount={pagination.pageCount} onPageChange={setPage} disabled={query.isPlaceholderData} label="调用明细分页" />
          ) : null}
        </>
      )}
    </section>
  );
}

/** 校管视角：本校用量与账单（只读，数据来自 `/usage*`，服务端已按租户裁剪）。 */
export function SchoolBilling() {
  const [maxMonth] = useState(() => beijingMonth());
  const [month, setMonth] = useState(maxMonth);
  const queryClient = useQueryClient();
  const summaryQuery = useUsageSummary(month);
  const summary = summaryQuery.data;

  const metrics = useMemo<BillingMetric[]>(() => {
    const totals = summary?.totals;
    if (!totals) return [];
    const tokens = totals.inputTokens + totals.outputTokens + totals.cachedInputTokens + totals.cachedOutputTokens;
    return [
      { key: "calls", icon: <ChartColumn size={18} />, label: "调用次数", value: exactNumber(totals.callCount), detail: monthLabel(month) },
      { key: "tokens", icon: <Coins size={18} />, label: "Token（含缓存）", value: compactNumber(tokens), detail: exactNumber(tokens) },
      { key: "pages", icon: <FileText size={18} />, label: "处理页数", value: exactNumber(totals.processedPages), detail: "按模型去重，重试不重复计页" },
      {
        key: "cost",
        icon: <CircleDollarSign size={18} />,
        label: "估算费用",
        value: money(totals.costCny),
        detail: totals.costCny === null ? "本月没有已定价的调用" : "仅统计已定价的调用",
      },
    ];
  }, [summary, month]);

  return (
    <div className="page-shell billing-page" data-billing-audience="school">
      <PageHeader
        title="用量与账单"
        icon={<CircleDollarSign />}
        summary={<span>本校全体教师的模型调用：Token、处理页数与估算费用。</span>}
        actions={
          <>
            <MonthStepper month={month} maxMonth={maxMonth} onChange={setMonth} />
            <button
              type="button"
              className="btn"
              disabled={summaryQuery.isFetching}
              onClick={() => void queryClient.invalidateQueries({ queryKey: qk.usage() })}
            >
              <RefreshCw className={summaryQuery.isFetching ? "spin" : ""} size={15} /> 刷新
            </button>
          </>
        }
      />
      {summaryQuery.isError ? (
        <QueryErrorBar error={summaryQuery.error} what="本校用量" onRetry={() => void summaryQuery.refetch()} />
      ) : (
        <>
          {summary ? <BillingMetrics metrics={metrics} /> : null}
          <section className="card billing-section" aria-labelledby="billing-models-heading">
            <div className="billing-section-head">
              <h2 id="billing-models-heading">按模型汇总</h2>
              <p>费用按调用发生时的单价快照计算；没有单价的调用显示「未定价」，不计入金额。</p>
            </div>
            <DataTable
              label={`${monthLabel(month)}本校模型用量`}
              columns={MODEL_COLUMNS}
              rows={summary?.items ?? []}
              rowKey={(item) => item.profileKey}
              loading={summaryQuery.isPending}
              loadingLabel="正在读取用量…"
              minWidth="720px"
              empty={{ title: "本月还没有调用记录" }}
            />
          </section>
          <Records key={month} month={month} />
        </>
      )}
    </div>
  );
}
