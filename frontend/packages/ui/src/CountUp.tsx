/**
 * 09c §4.2 / 规则 7：数字只从旧值滚到新值，≤ 600ms；第一次直接给终值；减少动态效果或测试里直接给终值。
 */
import { animate, MotionGlobalConfig, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";

import { ease } from "./motion";

export interface CountUpProps {
  value: number;
  format?: (value: number) => string;
  /** 秒，默认 .6，超过按 .6 算。 */
  duration?: number;
}

export function CountUp({ value, format = String, duration = 0.6 }: CountUpProps) {
  const [shown, setShown] = useState(value);
  const shownRef = useRef(value);
  const reduce = useReducedMotion();

  useEffect(() => {
    const from = shownRef.current;
    if (from === value) return;
    if (reduce || MotionGlobalConfig.skipAnimations) {
      shownRef.current = value;
      setShown(value);
      return;
    }
    const controls = animate(from, value, {
      duration: Math.min(duration, 0.6),
      ease: ease.out,
      onUpdate: (latest) => {
        const rounded = Math.round(latest);
        shownRef.current = rounded;
        setShown(rounded);
      },
      onComplete: () => {
        shownRef.current = value;
        setShown(value);
      },
    });
    return () => controls.stop();
  }, [value, duration, reduce]);

  return <span className="ui-count">{format(shown)}</span>;
}
