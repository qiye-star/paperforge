import { Link } from "react-router";

import type { UsageProfileSummary } from "@jianti/api-client";

import { useChartPalette } from "./chartPalette";
import { compactNumber, exactNumber, money } from "./format";
import { profileName } from "./usageSeries";

export interface UsageModelCardsProps {
  items: readonly UsageProfileSummary[];
  colors: ReadonlyMap<string, string>;
}

function averageText(item: UsageProfileSummary): string {
  if (item.averageCostPerPage !== null) return money(item.averageCostPerPage);
  return item.processedPages > 0 ? "未定价" : "—";
}

export function UsageModelCards({ items, colors }: UsageModelCardsProps) {
  const palette = useChartPalette();
  return (
    <div className="usage-model-grid">
      {items.map((item) => (
        <article className="usage-model-card" key={item.profileKey} data-profile-key={item.profileKey}>
          <div className="usage-model-title">
            <i style={{ background: colors.get(item.profileKey) ?? palette[0] }} />
            <div>
              <strong>{profileName(item)}</strong>
              <small>{item.model}</small>
            </div>
            <b title="本月费用">{money(item.costCny)}</b>
          </div>
          <div className="usage-model-meta">
            <span>{exactNumber(item.callCount)} 次调用</span>
            <span>处理 {exactNumber(item.processedPages)} 页</span>
            <span title={exactNumber(item.totalTokens)}>共 {compactNumber(item.totalTokens)} Token</span>
          </div>
          <div className="token-breakdown">
            <span>
              <small>输入</small>
              <strong>{compactNumber(item.inputTokens)}</strong>
            </span>
            <span>
              <small>缓存输入</small>
              <strong>{compactNumber(item.cachedInputTokens)}</strong>
            </span>
            <span>
              <small>输出</small>
              <strong>{compactNumber(item.outputTokens)}</strong>
            </span>
            <span>
              <small>缓存输出</small>
              <strong>{compactNumber(item.cachedOutputTokens)}</strong>
            </span>
            <span>
              <small>每页成本</small>
              <strong>{averageText(item)}</strong>
            </span>
          </div>
        </article>
      ))}
      {items.length === 0 ? (
        <div className="usage-empty">
          还没有启用的模型配置，本月也没有调用记录。<Link to="/settings/models">去添加模型配置</Link>
        </div>
      ) : null}
    </div>
  );
}
