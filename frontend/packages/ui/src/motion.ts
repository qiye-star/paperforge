/**
 * 09c §2.7（决策 50）：动效节奏的 JS 版。CSS 版在 tokens.css（--dur-* / --ease-*），两处数值一致。
 * motion 的时长单位是秒。
 */
import { useReducedMotion, type Transition } from "motion/react";

type Bezier = [number, number, number, number];

export const spring = {
  /** 指示条、开关、列表重排 */
  snappy: { type: "spring", stiffness: 520, damping: 40, mass: 0.8 },
  /** 对话框、侧拉面板、浮动操作条、侧栏收起、展开收起 */
  gentle: { type: "spring", stiffness: 300, damping: 32 },
  /** 勾、状态标记换形 */
  pop: { type: "spring", stiffness: 600, damping: 22 },
} as const satisfies Record<string, Transition>;

export const dur = { d1: 0.12, d2: 0.18, d3: 0.24, d4: 0.32 } as const;

const out: Bezier = [0.2, 0.8, 0.2, 1];
const inOut: Bezier = [0.6, 0, 0.2, 1];
const easeIn: Bezier = [0.4, 0, 1, 1];
export const ease = { out, inOut, in: easeIn } as const;

/** 规则 5：退场约为进场的 2/3。 */
export const exitTransition = {
  dialog: { duration: 0.14, ease: easeIn },
  sheet: { duration: 0.2, ease: easeIn },
  bar: { duration: 0.16, ease: easeIn },
  fade: { duration: 0.12 },
} as const satisfies Record<string, Transition>;

/** 规则 4：减少动态效果时只留 ≤ 120ms 的淡入淡出。transform 的位移由 MotionConfig reducedMotion="user" 关掉。 */
export function useMotionTransition(normal: Transition): Transition {
  const reduce = useReducedMotion();
  return reduce ? { duration: 0.1 } : normal;
}
