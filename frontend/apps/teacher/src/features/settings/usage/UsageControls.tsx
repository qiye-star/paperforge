import { ChevronLeft, ChevronRight } from "lucide-react";

import type { UsageProfileSummary } from "@jianti/api-client";

import { monthLabel, shiftMonth } from "./format";
import { ALL_PROFILES, profileOptionLabel, type UsageMetric } from "./usageSeries";

export interface UsageControlsProps {
  month: string;
  /** 北京时间的当前月份，不能再往后翻。 */
  maxMonth: string;
  onMonthChange: (month: string) => void;
  items: readonly UsageProfileSummary[];
  filter: string;
  onFilterChange: (filter: string) => void;
  metric: UsageMetric;
  onMetricChange: (metric: UsageMetric) => void;
}

const METRICS: ReadonlyArray<{ value: UsageMetric; label: string }> = [
  { value: "tokens", label: "Token" },
  { value: "cost", label: "费用" },
];

export function UsageControls({
  month,
  maxMonth,
  onMonthChange,
  items,
  filter,
  onFilterChange,
  metric,
  onMetricChange,
}: UsageControlsProps) {
  const atLatest = month >= maxMonth;
  return (
    <div className="usage-controls">
      <div className="month-stepper">
        <button type="button" aria-label="上个月" onClick={() => onMonthChange(shiftMonth(month, -1))}>
          <ChevronLeft size={16} />
        </button>
        <strong aria-live="polite">{monthLabel(month)}</strong>
        <button
          type="button"
          aria-label="下个月"
          disabled={atLatest}
          onClick={() => {
            if (!atLatest) onMonthChange(shiftMonth(month, 1));
          }}
        >
          <ChevronRight size={16} />
        </button>
      </div>
      <select aria-label="筛选模型" value={filter} onChange={(event) => onFilterChange(event.target.value)}>
        <option value={ALL_PROFILES}>全部模型</option>
        {items.map((item) => (
          <option key={item.profileKey} value={item.profileKey}>
            {profileOptionLabel(item)}
          </option>
        ))}
      </select>
      <div className="metric-switch" role="group" aria-label="图表指标">
        {METRICS.map((option) => (
          <button
            key={option.value}
            type="button"
            className={metric === option.value ? "active" : ""}
            aria-pressed={metric === option.value}
            onClick={() => onMetricChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}
