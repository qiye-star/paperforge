import { ChevronLeft, ChevronRight } from "lucide-react";

import { Select, SegmentedControl, type SelectOption } from "@jianti/ui";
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
  const modelOptions: SelectOption[] = [
    { value: ALL_PROFILES, label: "全部模型" },
    ...items.map((item) => ({ value: item.profileKey, label: profileOptionLabel(item) })),
  ];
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
      <Select variant="field" ariaLabel="筛选模型" value={filter} options={modelOptions} onChange={onFilterChange} />
      <SegmentedControl
        id="usage-metric"
        size="sm"
        ariaLabel="图表指标"
        className="usage-metric-switch"
        value={metric}
        onChange={onMetricChange}
        options={METRICS}
      />
    </div>
  );
}
