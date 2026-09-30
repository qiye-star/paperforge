import { Gauge, TriangleAlert } from "lucide-react";

import { useQuotaStatus, type QuotaPeriodStatus } from "@jianti/api-client";
import { EmptyState, PageHeader, SkeletonRows } from "@jianti/ui";

import { QueryErrorBar } from "../../components/QueryErrorBar";
import { beijingDateTimeLabel } from "../billing/format";
import { QuotaMeter } from "./QuotaMeter";
import { metricBreach, ON_EXCEED_LABELS, PERIOD_LABELS, QUOTA_METRICS, quotaLevel } from "./quotaLogic";
import "./quotas.css";

const PERIOD_ORDER: Record<QuotaPeriodStatus["period"], number> = { day: 0, month: 1 };

function PeriodCard({ quota }: { quota: QuotaPeriodStatus }) {
  return (
    <article className="card quota-card" data-period={quota.period}>
      <header>
        <strong>{PERIOD_LABELS[quota.period]}额度</strong>
        <span className={`pill ${quota.onExceed === "block" ? "orange" : "gray"}`}>
          {quota.onExceed === "block" ? "超出即暂停" : ON_EXCEED_LABELS[quota.onExceed]}
        </span>
        <small>北京时间 {beijingDateTimeLabel(quota.resetAt)} 重置</small>
      </header>
      {QUOTA_METRICS.map((metric) => {
        const limit = quota.limits[metric.limit];
        const used = quota.used[metric.used];
        const breach = metricBreach(quota.breaches, metric);
        return (
          <div className="quota-card-row" key={metric.limit} data-limit={metric.limit}>
            <span>{metric.label}</span>
            <QuotaMeter
              label={metric.label}
              used={used}
              limit={limit}
              level={quotaLevel(used, limit, breach !== undefined)}
              blocking={breach?.blocking === true}
              unit={metric.unit}
            />
          </div>
        );
      })}
    </article>
  );
}

/** 校管视角：本校平台模型额度（只读；额度由平台运营设置）。 */
export function SchoolQuotas() {
  const query = useQuotaStatus();
  const quotas = [...(query.data?.quotas ?? [])].sort((a, b) => PERIOD_ORDER[a.period] - PERIOD_ORDER[b.period]);
  const blocking = quotas.some((quota) => quota.breaches.some((breach) => breach.blocking));
  const warning = !blocking && quotas.some((quota) => quota.breaches.length > 0);

  return (
    <div className="page-shell quotas-page" data-quotas-audience="school">
      <PageHeader
        title="配额（查看）"
        icon={<Gauge />}
        summary={<span>本校使用平台模型的额度与已用量；额度由平台运营设置，如需调整请联系平台运营。</span>}
      />
      {query.isError ? (
        <QueryErrorBar error={query.error} what="本校额度" onRetry={() => void query.refetch()} />
      ) : query.isPending ? (
        <SkeletonRows rows={3} variant="question" label="正在读取额度…" />
      ) : quotas.length === 0 ? (
        <section className="card quota-section">
          <EmptyState title="本校没有额度限制" description="平台没有为本校设置模型额度；使用自己配置的模型也不占额度。" />
        </section>
      ) : (
        <>
          {blocking ? (
            <div className="quota-banner" role="alert" data-quota-banner="blocking">
              <TriangleAlert size={16} aria-hidden="true" />
              本校平台模型额度已用尽，教师发起识题、变式等调用会被暂停（quota_exceeded）。请联系平台运营调整额度。
            </div>
          ) : null}
          {warning ? (
            <div className="quota-banner" role="status" data-quota-banner="warning">
              <TriangleAlert size={16} aria-hidden="true" />
              本校平台模型用量已超过提醒线，调用暂不受影响。
            </div>
          ) : null}
          <div className="quota-card-grid">
            {quotas.map((quota) => (
              <PeriodCard key={quota.period} quota={quota} />
            ))}
          </div>
          <p className="muted quota-footnote">只有使用平台提供的模型才占额度，使用本校自带 Key 的模型不计入。</p>
        </>
      )}
    </div>
  );
}
