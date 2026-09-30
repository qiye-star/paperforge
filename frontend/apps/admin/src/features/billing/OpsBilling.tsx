import { useMemo, useState } from "react";
import { ChartColumn, CircleDollarSign, Coins, FileText, RefreshCw } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";

import { qk, usePlatformUsage } from "@jianti/api-client";
import { DataTable, PageHeader, SkeletonRows, type DataTableColumn } from "@jianti/ui";

import { BillingChart } from "./BillingChart";
import { BillingMetrics, type BillingMetric } from "./BillingMetrics";
import { QueryErrorBar } from "../../components/QueryErrorBar";
import { buildBillingRows, SCOPE_LABELS, sumCost, tenantCostBars, type BillingRow } from "./billingRows";
import { CostCell } from "./CostCell";
import { beijingMonth, compactNumber, exactNumber, monthLabel, money } from "./format";
import { MonthStepper } from "./MonthStepper";
import "./billing.css";

export const BILLING_FOOTNOTE =
  "费用按调用发生时的单价快照计算，改价不影响历史；没有单价的调用显示「未定价」，不计入金额；配置被删除的模型归入「已删除模型」；日期按北京时间统计。";

const COLUMNS: ReadonlyArray<DataTableColumn<BillingRow>> = [
  {
    key: "tenant",
    header: "租户",
    render: (row) => (row.showTenant ? <strong>{row.tenantName}</strong> : row.kind === "total" ? <span className="muted">全平台</span> : null),
  },
  {
    key: "model",
    header: "模型",
    render: (row) =>
      row.kind === "model" ? (
        <div className="billing-model">
          <span className={row.deleted ? "billing-model-deleted" : undefined}>{row.name}</span>
          <small>
            {row.sub}
            {row.scope !== "platform" ? <em className="pill gray">{SCOPE_LABELS[row.scope]}</em> : null}
          </small>
        </div>
      ) : (
        <strong>{row.name}</strong>
      ),
  },
  { key: "input", header: "输入 Token", align: "numeric", render: (row) => exactNumber(row.inputTokens) },
  { key: "output", header: "输出 Token", align: "numeric", render: (row) => exactNumber(row.outputTokens) },
  { key: "cached", header: "缓存 Token", align: "numeric", render: (row) => exactNumber(row.cachedTokens) },
  { key: "pages", header: "页数", align: "numeric", render: (row) => exactNumber(row.pages) },
  {
    key: "cost",
    header: "费用（CNY）",
    align: "numeric",
    render: (row) => <CostCell costCny={row.costCny} unpricedRecordCount={row.unpricedRecordCount} />,
  },
];

/** 运营视角：全平台租户 × 月 × 模型。 */
export function OpsBilling() {
  const [maxMonth] = useState(() => beijingMonth());
  const [month, setMonth] = useState(maxMonth);
  const queryClient = useQueryClient();
  const usage = usePlatformUsage(month);
  const summary = usage.data;

  const rows = useMemo(() => (summary ? buildBillingRows(summary) : []), [summary]);
  const bars = useMemo(() => (summary ? tenantCostBars(summary) : []), [summary]);
  const metrics = useMemo<BillingMetric[]>(() => {
    const totals = summary?.totals ?? [];
    const cost = sumCost(totals.map((entry) => entry.costCny));
    const unpriced = totals.reduce((sum, entry) => sum + entry.unpricedRecordCount, 0);
    const tokens = totals.reduce((sum, entry) => sum + entry.inputTokens + entry.outputTokens, 0);
    const pages = totals.reduce((sum, entry) => sum + entry.pages, 0);
    return [
      { key: "tenants", icon: <ChartColumn size={18} />, label: "有用量的租户", value: exactNumber(bars.length), detail: monthLabel(month) },
      { key: "tokens", icon: <Coins size={18} />, label: "Token（输入 + 输出）", value: compactNumber(tokens), detail: exactNumber(tokens) },
      { key: "pages", icon: <FileText size={18} />, label: "处理页数", value: exactNumber(pages), detail: "全平台合计" },
      {
        key: "cost",
        icon: <CircleDollarSign size={18} />,
        label: "估算费用",
        value: money(cost),
        detail: cost === null ? "本月没有已定价的调用" : unpriced > 0 ? `另有 ${exactNumber(unpriced)} 次调用未定价` : "全部调用均已定价",
      },
    ];
  }, [summary, bars.length, month]);

  return (
    <div className="page-shell billing-page" data-billing-audience="ops">
      <PageHeader
        title="用量与账单"
        icon={<CircleDollarSign />}
        summary={<span>按租户、月份和模型汇总 Token、页数与估算费用。</span>}
        actions={
          <>
            <MonthStepper month={month} maxMonth={maxMonth} onChange={setMonth} />
            <button
              type="button"
              className="btn"
              disabled={usage.isFetching}
              onClick={() => void queryClient.invalidateQueries({ queryKey: qk.platformUsage(month) })}
            >
              <RefreshCw className={usage.isFetching ? "spin" : ""} size={15} /> 刷新
            </button>
          </>
        }
      />

      {usage.isError ? (
        <QueryErrorBar error={usage.error} what="平台用量" onRetry={() => void usage.refetch()} />
      ) : (
        <>
          <BillingMetrics metrics={metrics} />
          <section className="card billing-section" aria-labelledby="billing-chart-heading">
            <div className="billing-section-head">
              <h2 id="billing-chart-heading">各租户估算费用</h2>
              <p>{monthLabel(month)}，按租户合计（含自带 Key 的调用）。</p>
            </div>
            {usage.isPending ? <SkeletonRows rows={3} variant="question" label="正在读取用量…" /> : <BillingChart bars={bars} month={month} />}
          </section>
          <section className="card billing-section" aria-labelledby="billing-table-heading">
            <div className="billing-section-head">
              <h2 id="billing-table-heading">租户 × 模型明细</h2>
              <p>{BILLING_FOOTNOTE}</p>
            </div>
            <DataTable
              label={`${monthLabel(month)}各租户模型用量`}
              columns={COLUMNS}
              rows={rows}
              rowKey={(row) => row.key}
              loading={usage.isPending}
              loadingLabel="正在读取用量…"
              stale={usage.isPlaceholderData}
              minWidth="860px"
              empty={{ title: "本月还没有调用记录", description: "有调用后，用量会按租户和模型出现在这里。" }}
            />
          </section>
        </>
      )}
    </div>
  );
}
