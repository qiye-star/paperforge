/**
 * 09c §4.13：空状态（灰色静止圈题 + 文字）与首次加载的骨架（灰块 + 1.3s 明暗呼吸，减少动态效果时静止）。
 */
import type { ReactNode } from "react";

import { LoopMark } from "./LoopMark";

export function EmptyState({ title, description, action, className }: { title: string; description?: string; action?: ReactNode; className?: string }) {
  return (
    <div className={["ui-empty", className].filter(Boolean).join(" ")}>
      <LoopMark size={40} tone="muted" bars />
      <strong>{title}</strong>
      {description ? <p>{description}</p> : null}
      {action ? <div className="ui-empty-action">{action}</div> : null}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <span className={["ui-skel", className].filter(Boolean).join(" ")} aria-hidden="true" />;
}

export function SkeletonRows({ rows, variant, label }: { rows: number; variant: "doc" | "question"; label?: string }) {
  return (
    <div className="ui-skel-rows" aria-busy="true">
      {label ? <span className="sr-only" role="status">{label}</span> : null}
      {Array.from({ length: rows }, (_, index) =>
        variant === "doc" ? (
          <div key={index} className="ui-skel-row doc" aria-hidden="true">
            <Skeleton className="circle" />
            <span className="ui-skel-lines"><Skeleton className="w60" /><Skeleton className="w30 sm" /></span>
            <Skeleton className="w40" />
          </div>
        ) : (
          <div key={index} className="ui-skel-row question" aria-hidden="true">
            <Skeleton className="box" />
            <span className="ui-skel-lines"><Skeleton className="w40 sm" /><Skeleton className="w90" /><Skeleton className="w70" /></span>
          </div>
        ),
      )}
    </div>
  );
}
