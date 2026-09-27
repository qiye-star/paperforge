import { TriangleAlert } from "lucide-react";

import type { QuotaPeriodStatus, QuotaStatus } from "@jianti/api-client";

import { beijingDateTimeLabel, exactNumber } from "./format";

type Limits = QuotaPeriodStatus["limits"];
type Used = QuotaPeriodStatus["used"];

const QUOTA_METRICS: ReadonlyArray<{ limit: keyof Limits; used: keyof Used; label: string; unit: string }> = [
  { limit: "maxPages", used: "pages", label: "识题页数", unit: " 页" },
  { limit: "maxVariations", used: "variations", label: "变式题数", unit: " 题" },
  { limit: "maxInputTokens", used: "inputTokens", label: "输入 Token", unit: "" },
  { limit: "maxOutputTokens", used: "outputTokens", label: "输出 Token", unit: "" },
];

const PERIOD_ORDER: Record<QuotaPeriodStatus["period"], number> = { day: 0, month: 1 };

/** 服务端 breach 的 `limitName` 是字段名（`max_pages`），与 `limits` 的 camel 键（`maxPages`）按字母比对。 */
function sameLimit(limitName: string, key: string): boolean {
  const normalize = (value: string) => value.replace(/_/g, "").toLowerCase();
  return normalize(limitName) === normalize(key);
}

function QuotaPeriodCard({ quota }: { quota: QuotaPeriodStatus }) {
  return (
    <article className="quota-period" data-period={quota.period}>
      <header>
        <strong>{quota.period === "day" ? "每日额度" : "每月额度"}</strong>
        {quota.onExceed === "block" ? (
          <span className="pill orange">超出即暂停</span>
        ) : (
          <span className="pill gray">超出仅提醒</span>
        )}
        <small>北京时间 {beijingDateTimeLabel(quota.windowEnd)} 重置</small>
      </header>
      {QUOTA_METRICS.map((metric) => {
        const limit = quota.limits[metric.limit];
        const used = quota.used[metric.used];
        const breach = quota.breaches.find((item) => sameLimit(item.limitName, metric.limit));
        const percent = limit !== null && limit > 0 ? Math.min(100, (used / limit) * 100) : limit === 0 ? 100 : 0;
        return (
          <div
            key={metric.limit}
            className={`quota-row${breach ? (breach.blocking ? " over blocking" : " over") : ""}`}
            data-limit={metric.limit}
          >
            <div className="quota-row-head">
              <span>{metric.label}</span>
              <b>
                {exactNumber(used)} / {limit === null ? "不限" : `${exactNumber(limit)}${metric.unit}`}
              </b>
            </div>
            {limit !== null ? (
              <div
                className="progress"
                role="progressbar"
                aria-label={`${metric.label}已用`}
                aria-valuemin={0}
                aria-valuemax={limit}
                aria-valuenow={Math.min(used, limit)}
              >
                <span style={{ width: `${percent}%` }} />
              </div>
            ) : null}
          </div>
        );
      })}
    </article>
  );
}

export interface QuotaPanelProps {
  status: QuotaStatus | undefined;
  isError: boolean;
}

/** 本校平台模型额度。租户没有配额时整块不显示；只有平台提供的模型调用才计入。 */
export function QuotaPanel({ status, isError }: QuotaPanelProps) {
  if (isError) return <p className="muted usage-quota-unavailable">暂时无法读取本校的平台模型额度。</p>;
  if (!status || status.quotas.length === 0) return null;

  const quotas = [...status.quotas].sort((a, b) => PERIOD_ORDER[a.period] - PERIOD_ORDER[b.period]);
  const blocking = quotas.some((quota) => quota.breaches.some((breach) => breach.blocking));
  const warning = !blocking && quotas.some((quota) => quota.breaches.length > 0);

  return (
    <section className="card usage-section usage-quota-panel" aria-labelledby="usage-quota-heading">
      <div className="usage-section-head">
        <div>
          <h2 id="usage-quota-heading">平台模型额度</h2>
          <p>按全校合计；只有使用平台提供的模型时才计入，使用自己配置的模型不占额度。</p>
        </div>
      </div>
      {blocking ? (
        <div className="quota-banner blocking" role="alert">
          <TriangleAlert size={16} />
          本校平台模型额度已用尽，请联系学校管理员或平台运营
        </div>
      ) : null}
      {warning ? (
        <div className="quota-banner" role="status">
          <TriangleAlert size={16} />
          本校平台模型用量已超过提醒线，调用暂不受影响。
        </div>
      ) : null}
      <div className="quota-period-grid">
        {quotas.map((quota) => (
          <QuotaPeriodCard key={quota.period} quota={quota} />
        ))}
      </div>
    </section>
  );
}
