/**
 * 14-A7：通用数据表（由教师端「调用明细」表提升而来）。纯展示、不取数：行数据、加载态、分页状态都由调用方注入。
 * - 列用类型化声明：`render` 优先，否则读 `accessor`；`numeric` 列右对齐且等宽数字。
 * - 加载中显示骨架（`SkeletonRows`），无数据显示 `EmptyState`；`stale` 表示正在换页，表体变淡。
 * - `stickyHeader` 让表头在容器纵向滚动时吸顶（需要给容器一个 `maxHeight`）。
 */
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

import { EmptyState, SkeletonRows } from "./EmptyState";

export interface DataTableColumn<T> {
  key: string;
  header: ReactNode;
  /** 单元格渲染；缺省时用 `accessor`。 */
  render?: (row: T, index: number) => ReactNode;
  accessor?: (row: T) => ReactNode;
  /** `numeric`：右对齐 + 等宽数字；`end`：仅右对齐。默认左对齐。 */
  align?: "start" | "end" | "numeric";
  /** 列宽（CSS 值，如 "120px"）。 */
  width?: string;
  /** 不换行。 */
  nowrap?: boolean;
}

export interface DataTableEmpty {
  title: string;
  description?: string;
  action?: ReactNode;
}

export interface DataTableProps<T> {
  columns: ReadonlyArray<DataTableColumn<T>>;
  rows: ReadonlyArray<T>;
  rowKey: (row: T, index: number) => string;
  /** 表格的可访问名称。 */
  label: string;
  loading?: boolean;
  /** 加载态的辅助文字。 */
  loadingLabel?: string;
  skeletonRows?: number;
  empty?: DataTableEmpty;
  /** 换页时保留旧数据并变淡。 */
  stale?: boolean;
  stickyHeader?: boolean;
  /** 配合 `stickyHeader`：容器最大高度（CSS 值）。 */
  maxHeight?: string;
  /** 表格最小宽度（CSS 值），窄屏时容器横向滚动。 */
  minWidth?: string;
  onRowClick?: (row: T) => void;
  className?: string;
}

function cellClass(column: { align?: DataTableColumn<unknown>["align"]; nowrap?: boolean }): string | undefined {
  const parts = [
    column.align === "numeric" ? "is-numeric" : column.align === "end" ? "is-end" : "",
    column.nowrap ? "is-nowrap" : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" ") : undefined;
}

/** 行内的可交互控件（勾选框、按钮、链接…）自己处理点击，不该同时触发整行的点击。 */
const INTERACTIVE = 'button, a, input, select, textarea, label, [role="checkbox"], [role="button"], [role="switch"]';

function fromInteractive(event: { target: EventTarget; currentTarget: Element }): boolean {
  const target = event.target;
  if (!(target instanceof Element)) return false;
  const hit = target.closest(INTERACTIVE);
  return hit !== null && event.currentTarget.contains(hit);
}

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  label,
  loading = false,
  loadingLabel = "正在加载…",
  skeletonRows = 6,
  empty = { title: "暂无数据" },
  stale = false,
  stickyHeader = false,
  maxHeight,
  minWidth,
  onRowClick,
  className,
}: DataTableProps<T>) {
  if (loading) {
    return (
      <div className={["ui-table-wrap", className].filter(Boolean).join(" ")}>
        <SkeletonRows rows={skeletonRows} variant="question" label={loadingLabel} />
      </div>
    );
  }
  if (rows.length === 0) {
    return (
      <div className={["ui-table-wrap", className].filter(Boolean).join(" ")}>
        <EmptyState title={empty.title} description={empty.description} action={empty.action} />
      </div>
    );
  }
  const wrapClass = ["ui-table-wrap", stickyHeader ? "is-sticky" : "", stale ? "is-stale" : "", className]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={wrapClass} style={maxHeight ? { maxHeight } : undefined}>
      <table className="ui-table" aria-label={label} aria-busy={stale || undefined} style={minWidth ? { minWidth } : undefined}>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.key} scope="col" className={cellClass(column)} style={column.width ? { width: column.width } : undefined}>
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr
              key={rowKey(row, index)}
              className={onRowClick ? "is-clickable" : undefined}
              tabIndex={onRowClick ? 0 : undefined}
              onClick={
                onRowClick
                  ? (event) => {
                      if (!fromInteractive(event)) onRowClick(row);
                    }
                  : undefined
              }
              onKeyDown={
                onRowClick
                  ? (event) => {
                      // 只响应行本身获得焦点时的 Enter / 空格；行内控件的按键交给控件。
                      if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
                        event.preventDefault();
                        onRowClick(row);
                      }
                    }
                  : undefined
              }
            >
              {columns.map((column) => (
                <td key={column.key} className={cellClass(column)}>
                  {column.render ? column.render(row, index) : column.accessor ? column.accessor(row) : null}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export interface PagerProps {
  /** 从 1 开始。 */
  page: number;
  pageCount: number;
  onPageChange: (page: number) => void;
  /** 换页请求进行中：两个按钮都禁用。 */
  disabled?: boolean;
  label?: string;
}

export function Pager({ page, pageCount, onPageChange, disabled = false, label = "分页" }: PagerProps) {
  const total = Math.max(1, pageCount);
  return (
    <nav className="ui-pager" aria-label={label}>
      <button type="button" aria-label="上一页" disabled={disabled || page <= 1} onClick={() => onPageChange(Math.max(1, page - 1))}>
        <ChevronLeft size={14} aria-hidden="true" /> 上一页
      </button>
      <span>
        第 {page} / {total} 页
      </span>
      <button type="button" aria-label="下一页" disabled={disabled || page >= total} onClick={() => onPageChange(Math.min(total, page + 1))}>
        下一页 <ChevronRight size={14} aria-hidden="true" />
      </button>
    </nav>
  );
}
