import { exactNumber } from "../billing/format";
import { usagePercent, type QuotaLevel } from "./quotaLogic";

export interface QuotaMeterProps {
  label: string;
  used: number;
  /** null = 不限。 */
  limit: number | null;
  level: QuotaLevel;
  /** 超额且正在阻断：进度条用「需要处理」色，其余超额/接近都是琥珀。 */
  blocking?: boolean;
  unit?: string;
}

/** 已用 / 上限 + 进度条。上限为 null 写「不限」且没有进度条。 */
export function QuotaMeter({ label, used, limit, level, blocking = false, unit = "" }: QuotaMeterProps) {
  const percent = usagePercent(used, limit);
  const state = level === "over" ? (blocking ? "blocking" : "notice") : level === "near" ? "notice" : "";
  return (
    <div className={`quota-meter${state ? ` is-${state}` : ""}`} data-level={level}>
      <div className="quota-meter-text">
        <b>{exactNumber(used)}</b>
        <span>
          {" / "}
          {limit === null ? "不限" : `${exactNumber(limit)}${unit ? ` ${unit}` : ""}`}
        </span>
      </div>
      {limit !== null ? (
        <div
          className="progress"
          role="progressbar"
          aria-label={`${label}已用`}
          aria-valuemin={0}
          aria-valuemax={limit}
          aria-valuenow={Math.min(used, limit)}
        >
          <span style={{ width: `${percent}%` }} />
        </div>
      ) : null}
    </div>
  );
}
