import type { ReactNode } from "react";

export interface BillingMetric {
  key: string;
  icon: ReactNode;
  label: string;
  value: string;
  detail: string;
}

/** 顶部指标卡（样式沿用 @jianti/ui 的 `.usage-metrics/.usage-metric`）。 */
export function BillingMetrics({ metrics }: { metrics: readonly BillingMetric[] }) {
  return (
    <div className="usage-metrics billing-metrics">
      {metrics.map((metric) => (
        <article key={metric.key} className="usage-metric" data-metric={metric.key}>
          <i>{metric.icon}</i>
          <div>
            <span>{metric.label}</span>
            <strong>{metric.value}</strong>
            <small>{metric.detail}</small>
          </div>
        </article>
      ))}
    </div>
  );
}
