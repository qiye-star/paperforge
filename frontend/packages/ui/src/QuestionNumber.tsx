import type { HTMLAttributes } from "react";

/**
 * 红圈题号（docs/rebuild/09b §5.1，决策 46）：朱红的圈只表示「需要老师处理」。
 *
 * - `tone="attention"`：白底朱红圈；`selected` 时朱红实心。
 * - `tone="neutral"`（默认）：灰底无圈；`selected` 时藏青实心。
 *
 * `className` 追加在 `q-no` 之后——调用方原有的类名（如审核台的 `question-number`）要保留，测试靠它找元素。
 */
export interface QuestionNumberProps extends HTMLAttributes<HTMLSpanElement> {
  value: string | number;
  tone?: "attention" | "neutral";
  selected?: boolean;
}

export function QuestionNumber({ value, tone = "neutral", selected = false, className, ...rest }: QuestionNumberProps) {
  const classes = ["q-no", tone === "attention" && "is-attention", selected && "is-selected", className]
    .filter(Boolean)
    .join(" ");
  return (
    <span className={classes} {...rest}>
      {value}
    </span>
  );
}
