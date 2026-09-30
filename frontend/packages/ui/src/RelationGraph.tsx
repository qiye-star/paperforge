/**
 * 14-F0：分层关系图。列 = 层级（如 教师 → 班级 → 学生），节点是按钮，连线是 SVG 覆盖层（三次曲线）。
 * 选中节点：高亮它的一跳邻居，并沿列的方向继续（选教师 → 其班级 → 这些班级的学生；选学生 → 其班级 → 教师），
 * 其余降到 0.32 不透明度。无动画虚线；窄屏（< 640px）退化成分组列表（同样的选中语义，无 SVG）。
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

export type RelationTone = "blue" | "teal" | "plum" | "violet" | "slate" | "olive";

export interface RelationNode {
  id: string;
  title: string;
  subtitle?: string;
  tone: RelationTone;
}

export interface RelationColumn {
  key: string;
  title: string;
  nodes: readonly RelationNode[];
}

export interface RelationEdge {
  from: string;
  to: string;
  label?: string;
}

export interface HighlightResult {
  nodes: Set<string>;
  /** 命中的边在 edges 数组里的下标。 */
  edges: Set<number>;
}

/**
 * 选中节点的连通子图。columnsOrder：每列的节点 id（下标即层级）。
 * 一跳邻居（上、下游都算）+ 沿远离选中节点的方向继续；边按两端所在列判定方向，同列的边与未知节点的边忽略。
 * selectedId 为空或不存在 → 空集合。
 */
export function highlightSet(
  edges: readonly RelationEdge[],
  columnsOrder: readonly (readonly string[])[],
  selectedId: string | null | undefined,
): HighlightResult {
  const result: HighlightResult = { nodes: new Set(), edges: new Set() };
  if (!selectedId) return result;
  const level = new Map<string, number>();
  columnsOrder.forEach((ids, index) => ids.forEach((id) => level.set(id, index)));
  if (!level.has(selectedId)) return result;

  // 下游：低层 → 高层；上游：高层 → 低层。
  const down = new Map<string, { to: string; edge: number }[]>();
  const up = new Map<string, { to: string; edge: number }[]>();
  edges.forEach((edge, index) => {
    const a = level.get(edge.from);
    const b = level.get(edge.to);
    if (a === undefined || b === undefined || a === b) return;
    const [lo, hi] = a < b ? [edge.from, edge.to] : [edge.to, edge.from];
    (down.get(lo) ?? down.set(lo, []).get(lo)!).push({ to: hi, edge: index });
    (up.get(hi) ?? up.set(hi, []).get(hi)!).push({ to: lo, edge: index });
  });

  result.nodes.add(selectedId);
  for (const adjacency of [down, up]) {
    const seen = new Set<string>([selectedId]);
    const queue = [selectedId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const next of adjacency.get(current) ?? []) {
        result.edges.add(next.edge);
        result.nodes.add(next.to);
        if (!seen.has(next.to)) {
          seen.add(next.to);
          queue.push(next.to);
        }
      }
    }
  }
  return result;
}

const NARROW_QUERY = "(max-width: 639px)";

function subscribeNarrow(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => undefined;
  const query = window.matchMedia(NARROW_QUERY);
  query.addEventListener?.("change", onChange);
  return () => query.removeEventListener?.("change", onChange);
}

function getNarrow(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(NARROW_QUERY).matches;
}

interface Segment {
  index: number;
  d: string;
  label?: string;
  lx: number;
  ly: number;
}

export interface RelationGraphProps {
  columns: readonly RelationColumn[];
  edges: readonly RelationEdge[];
  /** 受控选中；不传则内部管理。null = 未选中。 */
  selectedId?: string | null;
  onSelect?: (id: string | null) => void;
  /** 没有任何节点时显示。 */
  empty?: ReactNode;
  className?: string;
  "aria-label"?: string;
}

export function RelationGraph({ columns, edges, selectedId, onSelect, empty, className, "aria-label": ariaLabel }: RelationGraphProps) {
  const controlled = selectedId !== undefined;
  const [inner, setInner] = useState<string | null>(null);
  const current = controlled ? selectedId : inner;
  const narrow = useSyncExternalStore(subscribeNarrow, getNarrow, () => false);

  const order = useMemo(() => columns.map((column) => column.nodes.map((node) => node.id)), [columns]);
  const lit = useMemo(() => highlightSet(edges, order, current), [edges, order, current]);
  const hasSelection = current != null && lit.nodes.size > 0;

  const select = useCallback(
    (id: string) => {
      const next = current === id ? null : id;
      if (!controlled) setInner(next);
      onSelect?.(next);
    },
    [controlled, current, onSelect],
  );

  const total = columns.reduce((sum, column) => sum + column.nodes.length, 0);
  const rootClass = ["ui-rg", className].filter(Boolean).join(" ");
  if (total === 0) return <div className={`${rootClass} ui-rg-empty`}>{empty ?? null}</div>;

  const renderNode = (node: RelationNode) => {
    const dim = hasSelection && !lit.nodes.has(node.id);
    return (
      <button
        key={node.id}
        type="button"
        data-rg-node={node.id}
        className={["ui-rg-node", `ui-rg-tone-${node.tone}`, dim ? "is-dim" : ""].filter(Boolean).join(" ")}
        aria-pressed={current === node.id}
        onClick={() => select(node.id)}
      >
        <span className="ui-rg-node-title">{node.title}</span>
        {node.subtitle ? <span className="ui-rg-node-sub">{node.subtitle}</span> : null}
      </button>
    );
  };

  if (narrow) {
    return (
      <div className={`${rootClass} ui-rg-list`} aria-label={ariaLabel} data-rg-narrow>
        {columns.map((column) => (
          <section key={column.key} className="ui-rg-col">
            <h3 className="ui-rg-col-title">{column.title}</h3>
            <ul>{column.nodes.map((node) => <li key={node.id}>{renderNode(node)}</li>)}</ul>
          </section>
        ))}
      </div>
    );
  }

  return (
    <WideGraph
      className={rootClass}
      ariaLabel={ariaLabel}
      columns={columns}
      edges={edges}
      lit={lit}
      hasSelection={hasSelection}
      renderNode={renderNode}
    />
  );
}

interface WideGraphProps {
  className: string;
  ariaLabel?: string;
  columns: readonly RelationColumn[];
  edges: readonly RelationEdge[];
  lit: HighlightResult;
  hasSelection: boolean;
  renderNode: (node: RelationNode) => ReactNode;
}

function WideGraph({ className, ariaLabel, columns, edges, lit, hasSelection, renderNode }: WideGraphProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [segments, setSegments] = useState<Segment[]>([]);

  const measure = useCallback(() => {
    const root = rootRef.current;
    if (!root) return;
    const base = root.getBoundingClientRect();
    const level = new Map<string, number>();
    columns.forEach((column, index) => column.nodes.forEach((node) => level.set(node.id, index)));
    const rectOf = (id: string) => {
      const element = Array.from(root.querySelectorAll<HTMLElement>("[data-rg-node]")).find((el) => el.dataset.rgNode === id);
      return element ? element.getBoundingClientRect() : null;
    };
    const next: Segment[] = [];
    edges.forEach((edge, index) => {
      const a = level.get(edge.from);
      const b = level.get(edge.to);
      if (a === undefined || b === undefined || a === b) return;
      const [lo, hi] = a < b ? [edge.from, edge.to] : [edge.to, edge.from];
      const r1 = rectOf(lo);
      const r2 = rectOf(hi);
      if (!r1 || !r2) return;
      const x1 = r1.right - base.left;
      const y1 = r1.top + r1.height / 2 - base.top;
      const x2 = r2.left - base.left;
      const y2 = r2.top + r2.height / 2 - base.top;
      const mid = (x1 + x2) / 2;
      next.push({
        index,
        d: `M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`,
        label: edge.label,
        lx: mid,
        ly: (y1 + y2) / 2,
      });
    });
    setSegments((prev) => (sameSegments(prev, next) ? prev : next));
  }, [columns, edges]);

  useLayoutEffect(() => {
    measure();
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => measure());
    observer.observe(root);
    return () => observer.disconnect();
  }, [measure]);

  return (
    <div ref={rootRef} className={className} aria-label={ariaLabel}>
      <div className="ui-rg-cols" style={{ ["--rg-cols" as string]: columns.length }}>
        {columns.map((column) => (
          <section key={column.key} className="ui-rg-col" aria-label={column.title}>
            <h3 className="ui-rg-col-title">{column.title}</h3>
            {column.nodes.map((node) => renderNode(node))}
          </section>
        ))}
      </div>
      <svg className="ui-rg-svg" aria-hidden="true" focusable="false">
        {segments.map((segment) => {
          const on = lit.edges.has(segment.index);
          const state = hasSelection ? (on ? "is-on" : "is-dim") : "";
          return <path key={segment.index} className={["ui-rg-edge", state].filter(Boolean).join(" ")} d={segment.d} data-rg-edge={segment.index} />;
        })}
        {segments.map((segment) =>
          segment.label ? (
            <text
              key={`l${segment.index}`}
              className={["ui-rg-label", hasSelection && !lit.edges.has(segment.index) ? "is-dim" : ""].filter(Boolean).join(" ")}
              x={segment.lx}
              y={segment.ly}
            >
              {segment.label}
            </text>
          ) : null,
        )}
      </svg>
    </div>
  );
}

function sameSegments(a: readonly Segment[], b: readonly Segment[]): boolean {
  return a.length === b.length && a.every((s, i) => s.d === b[i]!.d && s.label === b[i]!.label);
}
