/**
 * 14-F0：竖向来源时间线（Stepper）。有序列表；当前步 aria-current="step"；连接线填充到当前步；
 * 各步依次淡入（40ms 间隔，减少动态效果时无延迟、无位移）。动效只用 m.* 的 opacity / transform。
 */
import { Check } from "lucide-react";
import { m, useReducedMotion } from "motion/react";
import type { ReactNode } from "react";

import { dur, ease } from "./motion";

export type StepStatus = "done" | "current" | "todo";

export interface StepperStep {
  key: string;
  title: string;
  meta?: string;
  time?: string;
  status: StepStatus;
  content?: ReactNode;
}

export interface StepperProps {
  steps: readonly StepperStep[];
  className?: string;
  "aria-label"?: string;
}

const STATUS_LABEL: Record<StepStatus, string> = { done: "已完成", current: "进行中", todo: "未开始" };
const STAGGER = 0.04;

export function Stepper({ steps, className, "aria-label": ariaLabel }: StepperProps) {
  const reduce = useReducedMotion();
  return (
    <ol className={["ui-stepper", className].filter(Boolean).join(" ")} aria-label={ariaLabel}>
      {steps.map((step, index) => {
        const last = index === steps.length - 1;
        // 连接线（本步 → 下一步）：本步已完成才填充，因此线恰好填到当前步。
        const filled = step.status === "done";
        return (
          <m.li
            key={step.key}
            className={`ui-step is-${step.status}`}
            aria-current={step.status === "current" ? "step" : undefined}
            initial={{ opacity: 0, y: reduce ? 0 : 4 }}
            animate={{
              opacity: 1,
              y: 0,
              transition: reduce ? { duration: 0.1 } : { duration: dur.d2, ease: ease.out, delay: index * STAGGER },
            }}
          >
            <span className="ui-step-rail" aria-hidden="true">
              <span className="ui-step-dot">{step.status === "done" ? <Check size={12} strokeWidth={3} /> : null}</span>
              {last ? null : (
                <span className="ui-step-line">
                  <m.span
                    className="ui-step-fill"
                    initial={{ scaleY: filled && reduce ? 1 : 0 }}
                    animate={{
                      scaleY: filled ? 1 : 0,
                      transition: reduce ? { duration: 0.1 } : { duration: dur.d3, ease: ease.out, delay: index * STAGGER + 0.06 },
                    }}
                  />
                </span>
              )}
            </span>
            <div className="ui-step-main">
              <div className="ui-step-head">
                <span className="ui-step-title">{step.title}</span>
                <span className="ui-step-sr">（{STATUS_LABEL[step.status]}）</span>
                {step.time ? <time className="ui-step-time">{step.time}</time> : null}
              </div>
              {step.meta ? <p className="ui-step-meta">{step.meta}</p> : null}
              {step.content ? <div className="ui-step-content">{step.content}</div> : null}
            </div>
          </m.li>
        );
      })}
    </ol>
  );
}
