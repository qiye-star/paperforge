/**
 * 得分环（`styles/student.css` 的 `.st-ring`）：`pathLength=1`，`stroke-dashoffset = 1 − 得分率`。
 * `reveal` 为真时加 `.reveal`，从 0 画到终点（1.1s）；数字本身不滚动，一开始就是终值。
 */
import type { CSSProperties, ReactNode } from "react";

export interface ScoreRingProps {
  /** 0~1 */
  rate: number;
  size: number;
  stroke?: number;
  reveal?: boolean;
  tone?: "right" | "sky";
  label?: string;
  children?: ReactNode;
  className?: string;
}

export function ScoreRing({ rate, size, stroke = 9, reveal = false, tone = "right", label, children, className }: ScoreRingProps) {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(rate) ? rate : 0));
  const off = Number((1 - clamped).toFixed(4));
  const valStyle = { "--off": off, strokeDashoffset: off } as CSSProperties;
  return (
    <div
      className={["st-ring", className].filter(Boolean).join(" ")}
      style={{ width: size, height: size }}
      role={label ? "img" : undefined}
      aria-label={label}
      data-reveal={reveal ? "true" : "false"}
    >
      <svg viewBox="0 0 120 120" aria-hidden="true">
        <circle className="track" cx="60" cy="60" r="52" strokeWidth={stroke} />
        <circle
          className={["val", tone === "right" ? "right" : "", reveal ? "reveal" : ""].filter(Boolean).join(" ")}
          cx="60"
          cy="60"
          r="52"
          strokeWidth={stroke}
          pathLength={1}
          strokeDasharray={1}
          style={valStyle}
        />
      </svg>
      {children ? <div className="in">{children}</div> : null}
    </div>
  );
}

