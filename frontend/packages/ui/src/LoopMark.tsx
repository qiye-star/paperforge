/**
 * 09c §4.3：圈题的那一笔（Brand.tsx 的 BRAND_LOOP_PATH，pathLength=1 + stroke-dashoffset）。
 * 静止时画成完整一圈；animated 循环画出（1.6s，只给「正在进行」）；"once" 画一圈后停住（拖放遮罩）。
 */
import { BRAND_LOOP_PATH } from "./Brand";

export interface LoopMarkProps {
  size: number;
  animated?: boolean | "once";
  tone?: "primary" | "muted" | "current";
  /** 带三道横条（完整的圈题标志形状，单色）。 */
  bars?: boolean;
  className?: string;
  /** 需要单独朗读时传；不传则 aria-hidden。 */
  title?: string;
}

export function LoopMark({ size, animated = false, tone = "primary", bars = false, className, title }: LoopMarkProps) {
  const classes = ["ui-loop", `tone-${tone}`, animated === "once" ? "draw-once" : animated ? "drawing" : "", className]
    .filter(Boolean)
    .join(" ");
  return (
    <svg
      className={classes}
      width={size}
      height={size}
      viewBox="0 0 100 100"
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      focusable="false"
    >
      <path className="ui-loop-stroke" d={BRAND_LOOP_PATH} pathLength={1} />
      {bars ? (
        <>
          <rect x="32" y="35" width="39" height="6.5" rx="3.25" />
          <rect x="32" y="48" width="39" height="6.5" rx="3.25" />
          <rect x="32" y="61" width="26" height="6.5" rx="3.25" />
        </>
      ) : null}
    </svg>
  );
}
