/**
 * 09c §4.1：分段控件 / 页签。选中项下面的指示块是 m.span layoutId，spring.snappy 滑过去；count 用 CountUp；
 * hidden 的项不渲染（「失败」为 0 时隐藏）；左右方向键切换并聚焦。只有选中项在 Tab 顺序里（roving tabindex）。
 */
import { m } from "motion/react";
import { useRef, type ReactNode } from "react";

import { CountUp } from "./CountUp";
import { spring } from "./motion";

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  count?: number;
  tone?: "attention";
  hidden?: boolean;
  icon?: ReactNode;
  /** 只有图标时必填：作 title 与 aria-label。 */
  title?: string;
  /** 挂到按钮上的 data-* 属性（如 { "data-doc-tab": "all" }）。 */
  data?: Record<string, string>;
}

export interface SegmentedControlProps<T extends string> {
  value: T;
  onChange: (value: T) => void;
  options: readonly SegmentedOption<T>[];
  ariaLabel: string;
  role?: "tablist" | "radiogroup";
  size?: "md" | "sm";
  /** 页面内唯一；用作指示块的 layoutId。 */
  id: string;
  className?: string;
}

export function SegmentedControl<T extends string>({
  value, onChange, options, ariaLabel, role = "tablist", size = "md", id, className,
}: SegmentedControlProps<T>) {
  const visible = options.filter((option) => !option.hidden);
  const buttons = useRef(new Map<T, HTMLButtonElement>());
  const focusValue = visible.some((option) => option.value === value) ? value : visible[0]?.value;
  const itemRole = role === "tablist" ? "tab" : "radio";

  function move(from: T, delta: 1 | -1) {
    const index = visible.findIndex((option) => option.value === from);
    const next = visible[(index + delta + visible.length) % visible.length];
    if (!next) return;
    onChange(next.value);
    buttons.current.get(next.value)?.focus();
  }

  return (
    <div className={["ui-seg", `ui-seg-${size}`, className].filter(Boolean).join(" ")} role={role} aria-label={ariaLabel}>
      {visible.map((option) => {
        const selected = option.value === value;
        const iconOnly = typeof option.label !== "string" && Boolean(option.title);
        return (
          <button
            key={option.value}
            type="button"
            role={itemRole}
            ref={(element) => {
              if (element) buttons.current.set(option.value, element);
              else buttons.current.delete(option.value);
            }}
            aria-selected={role === "tablist" ? selected : undefined}
            aria-checked={role === "radiogroup" ? selected : undefined}
            aria-label={iconOnly ? option.title : undefined}
            title={option.title}
            tabIndex={option.value === focusValue ? 0 : -1}
            className={selected ? "active" : undefined}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowRight") {
                event.preventDefault();
                move(option.value, 1);
              } else if (event.key === "ArrowLeft") {
                event.preventDefault();
                move(option.value, -1);
              }
            }}
            {...option.data}
          >
            {selected ? <m.span className="ui-seg-ind" layoutId={`seg-${id}`} transition={spring.snappy} aria-hidden="true" /> : null}
            <span className="ui-seg-label">
              {option.icon}
              {option.label}
            </span>
            {option.count !== undefined ? (
              <span className={option.tone === "attention" ? "ui-seg-count attention" : "ui-seg-count"}>
                <CountUp value={option.count} />
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
