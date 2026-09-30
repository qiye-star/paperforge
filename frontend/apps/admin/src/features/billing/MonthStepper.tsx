import { ChevronLeft, ChevronRight } from "lucide-react";

import { monthLabel, shiftMonth } from "./format";

export interface MonthStepperProps {
  month: string;
  /** 北京时间的当前月份，不能再往后翻。 */
  maxMonth: string;
  onChange: (month: string) => void;
}

/** 月份步进器（样式沿用 @jianti/ui 全局的 `.month-stepper`）。 */
export function MonthStepper({ month, maxMonth, onChange }: MonthStepperProps) {
  const atLatest = month >= maxMonth;
  return (
    <div className="month-stepper">
      <button type="button" aria-label="上个月" onClick={() => onChange(shiftMonth(month, -1))}>
        <ChevronLeft size={16} />
      </button>
      <strong aria-live="polite">{monthLabel(month)}</strong>
      <button
        type="button"
        aria-label="下个月"
        disabled={atLatest}
        onClick={() => {
          if (!atLatest) onChange(shiftMonth(month, 1));
        }}
      >
        <ChevronRight size={16} />
      </button>
    </div>
  );
}
