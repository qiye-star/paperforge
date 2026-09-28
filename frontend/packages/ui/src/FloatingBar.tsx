/**
 * 09c §4.11：浮动操作条。固定在内容区底部居中（left 读 .app-frame 上的 --side-w，所以不走 portal）；
 * 磨砂 glass-float；进 spring.gentle 从下方 24px，出 160ms。x: -50% 交给 motion，与 y 合成一个 transform。
 */
import { AnimatePresence, m, useReducedMotion } from "motion/react";
import type { ReactNode } from "react";

import { exitTransition, spring } from "./motion";

export function FloatingBar({ open, ariaLabel, children, className }: { open: boolean; ariaLabel: string; children: ReactNode; className?: string }) {
  const reduce = useReducedMotion();
  return (
    <AnimatePresence>
      {open ? (
        <m.div
          key="floatbar"
          role="toolbar"
          aria-label={ariaLabel}
          className={["ui-floatbar", "glass-float", className].filter(Boolean).join(" ")}
          style={{ x: "-50%" }}
          initial={{ opacity: 0, y: reduce ? 0 : 24 }}
          animate={{ opacity: 1, y: 0, transition: reduce ? { duration: 0.1 } : spring.gentle }}
          exit={{ opacity: 0, y: reduce ? 0 : 12, transition: exitTransition.bar }}
        >
          {children}
        </m.div>
      ) : null}
    </AnimatePresence>
  );
}
