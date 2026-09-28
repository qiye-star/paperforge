import { useMemo, useState } from "react";
import { Link } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { ChartColumn, KeyRound, LoaderCircle, RefreshCw } from "lucide-react";

import {
  ApiError,
  qk,
  useActiveTenantRole,
  useQuotaStatus,
  useUsageSummary,
  type UsageProfileSummary,
} from "@jianti/api-client";
import { PageHeader } from "@jianti/ui";

import { useChartPalette } from "./chartPalette";
import { beijingMonth, monthLabel } from "./format";
import { QuotaPanel } from "./QuotaPanel";
import { UsageControls } from "./UsageControls";
import { UsageDailyChart } from "./UsageDailyChart";
import { UsageMetrics } from "./UsageMetrics";
import { UsageModelCards } from "./UsageModelCards";
import { UsageRecordsTable } from "./UsageRecordsTable";
import {
  ALL_PROFILES,
  buildChart,
  colorMap,
  filteredTotals,
  recordsProfileFilter,
  resolveFilter,
  visibleItems,
  type UsageMetric,
} from "./usageSeries";
import "./usage.css";

const EMPTY_ITEMS: readonly UsageProfileSummary[] = [];

export const USAGE_FOOTNOTE =
  "费用按调用发生时配置的单价快照计算，修改单价只影响之后的调用；缓存价留空时按普通价估算；日期按北京时间统计。";

function SummaryError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const code = error instanceof ApiError ? error.code : null;
  if (code === "forbidden" || code === "not_found") {
    return (
      <div className="form-error usage-error" role="alert">
        <span>当前账号没有查看模型用量的权限。</span>
      </div>
    );
  }
  return (
    <div className="form-error usage-error" role="alert">
      <span>用量读取失败{error instanceof ApiError ? `：${error.detail}` : "，请检查网络后重试。"}</span>
      <button type="button" className="btn" onClick={onRetry}>
        重试
      </button>
    </div>
  );
}

/** 用量与费用页（`/settings/usage`，docs/rebuild/10c §3.2；外观见 docs/rebuild/09b，画布 `J-Usage`）。 */
export function ModelUsagePage() {
  const [maxMonth] = useState(() => beijingMonth());
  const [month, setMonth] = useState(maxMonth);
  const [filter, setFilter] = useState<string>(ALL_PROFILES);
  const [metric, setMetric] = useState<UsageMetric>("tokens");

  const isSchoolAdmin = useActiveTenantRole() === "school_admin";
  const queryClient = useQueryClient();
  const summaryQuery = useUsageSummary(month);
  const quotaQuery = useQuotaStatus();

  const summary = summaryQuery.data;
  const items = summary?.items ?? EMPTY_ITEMS;
  const activeFilter = resolveFilter(items, filter);
  const palette = useChartPalette();
  const colors = useMemo(() => colorMap(items, palette), [items, palette]);
  const chart = useMemo(
    () => (summary ? buildChart(summary, activeFilter, metric, colors) : null),
    [summary, activeFilter, metric, colors],
  );
  const totals = useMemo(() => (summary ? filteredTotals(summary, activeFilter) : null), [summary, activeFilter]);
  const cards = useMemo(() => visibleItems(items, activeFilter), [items, activeFilter]);

  const recordsProfileId = recordsProfileFilter(summary ? items : null, filter);
  const selectedDeleted = activeFilter !== ALL_PROFILES && recordsProfileId === undefined;
  const refreshing = summaryQuery.isFetching || quotaQuery.isFetching;

  return (
    <div className="page-shell model-settings-page usage-page">
      <PageHeader
        className="model-settings-header"
        title="用量与费用"
        icon={<ChartColumn />}
        summary={
          <span>
            按月份和模型查看 Token、处理页数与估算费用；
            {isSchoolAdmin ? "统计全校教师的调用。" : "仅统计你本人的调用。"}
          </span>
        }
        actions={
          <>
            <Link className="btn" to="/settings/models">
              <KeyRound size={15} /> 管理模型配置
            </Link>
            <button
              type="button"
              className="btn"
              disabled={refreshing}
              onClick={() => void queryClient.invalidateQueries({ queryKey: qk.usage() })}
            >
              <RefreshCw className={refreshing ? "spin" : ""} size={15} /> 刷新用量
            </button>
          </>
        }
      />

      <section className="card usage-panel usage-section" aria-labelledby="usage-heading">
        <div className="usage-panel-head">
          <div>
            <h2 id="usage-heading">用量与成本</h2>
            <p>{monthLabel(month)}的调用按天、按模型汇总；Token 含输入、输出与缓存。</p>
          </div>
          <UsageControls
            month={month}
            maxMonth={maxMonth}
            onMonthChange={setMonth}
            items={items}
            filter={activeFilter}
            onFilterChange={setFilter}
            metric={metric}
            onMetricChange={setMetric}
          />
        </div>

        {summaryQuery.isPending ? (
          <div className="usage-loading usage-summary-loading">
            <LoaderCircle className="spin" size={20} /> 正在读取用量…
          </div>
        ) : summaryQuery.isError || !summary || !chart || !totals ? (
          <SummaryError error={summaryQuery.error} onRetry={() => void summaryQuery.refetch()} />
        ) : (
          <>
            <UsageMetrics totals={totals} today={summary.today} />
            <UsageDailyChart chart={chart} metric={metric} month={summary.month} />
            <UsageModelCards items={cards} colors={colors} />
          </>
        )}
        <p className="usage-footnote">{USAGE_FOOTNOTE}</p>
      </section>

      <QuotaPanel status={quotaQuery.data} isError={quotaQuery.isError} />

      <UsageRecordsTable
        key={`${month}|${recordsProfileId ?? ALL_PROFILES}`}
        month={month}
        modelProfileId={recordsProfileId}
        unfilterableProfile={selectedDeleted}
        showTeacher={isSchoolAdmin}
      />
    </div>
  );
}
