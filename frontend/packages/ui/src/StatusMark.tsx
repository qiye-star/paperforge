/**
 * 09c §4.3：状态标记。kind 变化时旧形状缩小淡出、新形状 spring.pop 从 .5 弹到 1；朱红圈与绿勾进入时一笔画出。
 * 首屏不表演：第一次渲染不画笔画、不弹。
 */
import { AnimatePresence, m } from "motion/react";
import { useState } from "react";

import { BRAND_LOOP_PATH } from "./Brand";
import { exitTransition, spring } from "./motion";

export type StatusKind = "queued" | "running" | "attention" | "done" | "notice";

export interface StatusMarkProps {
  kind: StatusKind;
  label: string;
  size?: 16 | 20;
  className?: string;
}

function Glyph({ kind, draw }: { kind: StatusKind; draw: boolean }) {
  const drawClass = draw ? " ui-draw" : "";
  switch (kind) {
    case "queued":
      return <svg viewBox="0 0 20 20" aria-hidden="true"><circle className="ring" cx="10" cy="10" r="7.5" /></svg>;
    case "running":
      return (
        <svg viewBox="0 0 100 100" aria-hidden="true">
          <path className="loop" pathLength={1} d={BRAND_LOOP_PATH} />
          <circle className="dot" cx="50" cy="52" r="8" />
        </svg>
      );
    case "attention":
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <circle className={`ring${drawClass}`} pathLength={1} cx="10" cy="10" r="7.5" transform="rotate(-90 10 10)" />
          <circle className="dot" cx="10" cy="10" r="2.4" />
        </svg>
      );
    case "done":
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <circle className="ring" cx="10" cy="10" r="7.5" />
          <path className={`tick${drawClass}`} pathLength={1} d="m6.6 10.3 2.3 2.3 4.6-5" />
        </svg>
      );
    case "notice":
      return (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <circle className="ring" cx="10" cy="10" r="7.5" />
          <path className="bang" d="M10 6.2v4.6" />
          <path className="bang" d="M10 13.6v.1" />
        </svg>
      );
  }
}

export function StatusMark({ kind, label, size = 20, className }: StatusMarkProps) {
  // 只在 kind 真的变过之后才画笔画（首屏不表演）。渲染期同步修正状态是 React 认可的写法。
  const [first, setFirst] = useState(kind);
  const [changed, setChanged] = useState(false);
  if (!changed && kind !== first) {
    setChanged(true);
    setFirst(kind);
  }
  return (
    <span
      className={["ui-status-mark", `sm-${kind}`, className].filter(Boolean).join(" ")}
      role="img"
      aria-label={label}
      style={{ width: size, height: size }}
    >
      <AnimatePresence mode="popLayout" initial={false}>
        <m.span
          key={kind}
          className="ui-status-glyph"
          initial={{ opacity: 0, scale: 0.5 }}
          animate={{ opacity: 1, scale: 1, transition: spring.pop }}
          exit={{ opacity: 0, scale: 0.6, transition: exitTransition.fade }}
        >
          <Glyph kind={kind} draw={changed} />
        </m.span>
      </AnimatePresence>
    </span>
  );
}
