/**
 * 09c §4.7：勾选框。<button role="checkbox" aria-checked>；选中时框 spring.pop 轻弹、勾一笔画出（CSS 180ms）；mixed 是横杠。
 * 题库卡片的 `.question-check` 用 className 挂上去，aria-label 原样。
 */
import { m } from "motion/react";
import type { ReactNode } from "react";

import { spring } from "./motion";

export interface CheckboxProps {
  checked: boolean | "mixed";
  onChange: (next: boolean) => void;
  ariaLabel?: string;
  label?: ReactNode;
  disabled?: boolean;
  className?: string;
}

export function Checkbox({ checked, onChange, ariaLabel, label, disabled = false, className }: CheckboxProps) {
  const on = checked === true;
  const mixed = checked === "mixed";
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={mixed ? "mixed" : on}
      aria-label={ariaLabel}
      disabled={disabled}
      className={["ui-check", on ? "checked" : "", mixed ? "mixed" : "", className].filter(Boolean).join(" ")}
      onClick={() => onChange(!on)}
    >
      <m.span
        className="ui-check-box"
        aria-hidden="true"
        initial={false}
        animate={on || mixed ? "on" : "off"}
        variants={{ on: { scale: [0.86, 1], transition: spring.pop }, off: { scale: 1 } }}
      >
        <svg viewBox="0 0 12 12">
          <path d="M2.5 6.2 5 8.6 9.6 3.6" pathLength={1} />
        </svg>
      </m.span>
      {label ? <span className="ui-check-label">{label}</span> : null}
    </button>
  );
}
