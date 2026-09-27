import type { ReactNode } from "react";
import { Activity, ChartColumn, CircleDollarSign, Coins, FileText } from "lucide-react";

import type { UsageTotals } from "@jianti/api-client";

import { compactNumber, exactNumber, money } from "./format";

function MetricCard({
  icon,
  label,
  value,
  detail,
  title,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  detail: string;
  title?: string;
}) {
  return (
    <article className="usage-metric">
      <i>{icon}</i>
      <div>
        <span>{label}</span>
        <strong title={title}>{value}</strong>
        <small>{detail}</small>
      </div>
    </article>
  );
}

export interface UsageMetricsProps {
  totals: UsageTotals;
  /** 服务端给的「今天」；查看的不是本月时为 null，今日数字此时没有意义。 */
  today: string | null;
}

export function UsageMetrics({ totals, today }: UsageMetricsProps) {
  const inMonth = today !== null;
  const todayDetail = !inMonth
    ? "非本月"
    : totals.todayTokens === 0
      ? "今天还没有调用"
      : `今日估算费用 ${money(totals.todayCostCny)}`;
  const averageText =
    totals.averageCostPerPage !== null ? money(totals.averageCostPerPage) : totals.processedPages > 0 ? "未定价" : "—";

  return (
    <div className="usage-metrics usage-metrics-five">
      <MetricCard
        icon={<Activity size={18} />}
        label="今日 Token"
        value={inMonth ? compactNumber(totals.todayTokens) : "—"}
        title={inMonth ? exactNumber(totals.todayTokens) : undefined}
        detail={todayDetail}
      />
      <MetricCard
        icon={<ChartColumn size={18} />}
        label="本月 Token"
        value={compactNumber(totals.totalTokens)}
        title={exactNumber(totals.totalTokens)}
        detail={`${exactNumber(totals.callCount)} 次调用，输入与输出（含缓存）`}
      />
      <MetricCard
        icon={<CircleDollarSign size={18} />}
        label="本月估算费用"
        value={money(totals.costCny)}
        detail="仅统计已定价的调用"
      />
      <MetricCard
        icon={<FileText size={18} />}
        label="本月处理页数"
        value={exactNumber(totals.processedPages)}
        detail="按模型去重页面，重试不重复计页"
      />
      <MetricCard
        icon={<Coins size={18} />}
        label="平均每页成本"
        value={averageText}
        detail="识题费用 ÷ 已定价页数"
      />
    </div>
  );
}
