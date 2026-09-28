/**
 * 09c §4.4：高度展开收起（motion 的 height:"auto"，规则 1 的例外之一）。进 spring.gentle、出 200ms；
 * 收起后卸载子树（keepMounted 时改为 hidden）。减少动态效果时 ≤ 100ms。
 */
import { AnimatePresence, m, useReducedMotion } from "motion/react";
import { useState, type ReactNode } from "react";

import { exitTransition, spring } from "./motion";

export interface CollapseProps {
  open: boolean;
  children: ReactNode;
  id?: string;
  onExited?: () => void;
  keepMounted?: boolean;
  className?: string;
}

export function Collapse({ open, children, id, onExited, keepMounted = false, className }: CollapseProps) {
  const reduce = useReducedMotion();
  const enter = reduce ? { duration: 0.1 } : spring.gentle;
  const leave = reduce ? { duration: 0.1 } : exitTransition.sheet;
  const classes = ["ui-collapse", className].filter(Boolean).join(" ");
  const [hidden, setHidden] = useState(!open);
  if (open && hidden) setHidden(false);

  if (keepMounted) {
    return (
      <m.div
        id={id}
        className={classes}
        hidden={hidden}
        initial={false}
        animate={open ? { height: "auto", opacity: 1, transition: enter, transitionEnd: { overflow: "visible" } } : { height: 0, opacity: 0, overflow: "hidden", transition: leave }}
        style={{ overflow: open ? undefined : "hidden" }}
        onAnimationComplete={() => {
          if (!open) {
            setHidden(true);
            onExited?.();
          }
        }}
      >
        {children}
      </m.div>
    );
  }

  return (
    <AnimatePresence initial={false} onExitComplete={onExited}>
      {open ? (
        <m.div
          key="collapse"
          id={id}
          className={classes}
          style={{ overflow: "hidden" }}
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: "auto", opacity: 1, transition: enter, transitionEnd: { overflow: "visible" } }}
          exit={{ height: 0, opacity: 0, overflow: "hidden", transition: leave }}
        >
          {children}
        </m.div>
      ) : null}
    </AnimatePresence>
  );
}
