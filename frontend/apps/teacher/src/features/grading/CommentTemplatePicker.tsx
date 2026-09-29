/**
 * 「常用评语」弹出层（13 追加需求：评语模板），接在 ScorePanel / 整卷评语预留的插槽上。
 *
 * - 按钮 aria-haspopup=listbox；弹出层用 09c 的 `.ui-pop` 外观，挂到 body（不被卡片的 overflow 截掉），position:fixed，
 *   下方放不下就向上开；淡入 + 轻微缩放（只动 transform / opacity）。
 * - 只在打开时取数（`enabled: open`，与 `useCommentTemplates` 同一缓存键 / 取数函数）——批改台一页几十张卡片，不能每张都发请求。
 * - 列表：本人的在前，内置预设在后并带「预设」小标签；点一条 = 插入评语框（已有文字时用「；」接在末尾）、关闭、焦点回评语框。
 * - 键盘（焦点在列表上）：↑↓ 选择、Home / End、Enter 插入、Esc 关闭并把焦点还给评语框（阻止冒泡，免得关掉外层对话框）、
 *   Tab 关闭。批改台的 J/K/数字键在列表里不生效（`role="listbox"` 在它们的放行名单里）。
 * - 底部「管理常用评语…」打开 `CommentTemplateManager`，页签默认是这个按钮的类别。
 * - `disabled`（作业已关闭 / 请求中）：按钮随评语框一起禁用，带同样的 `title`。
 */
import { fetchCommentTemplates, qk, type CommentTemplate, type CommentTemplateKind } from "@jianti/api-client";
import { useQuery } from "@tanstack/react-query";
import { MessageSquareText } from "lucide-react";
import { m } from "motion/react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";

import { CommentTemplateManager } from "./CommentTemplateManager";
import { describeTemplateError, orderTemplates } from "./gradingModel";

export interface CommentTemplatePickerProps {
  kind: CommentTemplateKind;
  disabled?: boolean;
  title?: string;
  onInsert: (text: string) => void;
  /** 把焦点还给评语框（插入后、Esc 关闭后）。 */
  focusInput: () => void;
}

const POP_WIDTH = 300;
const POP_ESTIMATE = 320;

interface Position {
  left: number;
  top?: number;
  bottom?: number;
  up: boolean;
}

export function CommentTemplatePicker({ kind, disabled = false, title, onInsert, focusInput }: CommentTemplatePickerProps) {
  const autoId = useId();
  const listId = `ctpl${autoId.replace(/:/g, "")}`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [managing, setManaging] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [position, setPosition] = useState<Position | null>(null);

  const query = useQuery({
    queryKey: qk.commentTemplates(kind),
    queryFn: () => fetchCommentTemplates(kind),
    enabled: open,
  });
  const items = useMemo(() => orderTemplates(query.data ?? []), [query.data]);

  const place = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const below = window.innerHeight - rect.bottom;
    const up = below < POP_ESTIMATE + 8 && rect.top > below;
    setPosition({
      left: Math.max(8, Math.min(rect.left, window.innerWidth - 8 - POP_WIDTH)),
      top: up ? undefined : rect.bottom + 4,
      bottom: up ? window.innerHeight - rect.top + 4 : undefined,
      up,
    });
  }, []);

  useLayoutEffect(() => {
    if (open) place();
    else setPosition(null);
  }, [open, place]);

  // 弹出层挂上后把焦点放到列表上（键盘 ↑↓ / Enter / Esc 都在列表上处理）。
  useEffect(() => {
    if (open && position) listRef.current?.focus({ preventScroll: true });
  }, [open, position]);

  // 列表到了之后选中项回到第一条。
  useEffect(() => {
    setActiveIndex(0);
  }, [query.data]);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (popRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onReflow = () => place();
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("resize", onReflow);
    window.addEventListener("scroll", onReflow, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", onReflow);
      window.removeEventListener("scroll", onReflow, true);
    };
  }, [open, place]);

  useEffect(() => {
    if (open) document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIndex, listId]);

  function close(returnFocus: boolean) {
    setOpen(false);
    if (returnFocus) focusInput();
  }

  function insert(item: CommentTemplate | undefined) {
    if (!item) return;
    onInsert(item.text);
    close(true);
  }

  function onListKeyDown(event: ReactKeyboardEvent) {
    const count = items.length;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        if (count > 0) setActiveIndex((index) => (index + 1) % count);
        return;
      case "ArrowUp":
        event.preventDefault();
        if (count > 0) setActiveIndex((index) => (index - 1 + count) % count);
        return;
      case "Home":
        event.preventDefault();
        setActiveIndex(0);
        return;
      case "End":
        event.preventDefault();
        setActiveIndex(Math.max(count - 1, 0));
        return;
      case "Enter":
        event.preventDefault();
        event.stopPropagation();
        insert(items[activeIndex]);
        return;
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        close(true);
        return;
      case "Tab":
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
        return;
      default:
    }
  }

  const activeId = activeIndex < items.length ? `${listId}-${activeIndex}` : undefined;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="btn btn-sm grading-template-trigger"
        data-action="comment-templates"
        data-kind={kind}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        disabled={disabled}
        title={title}
        onClick={() => (open ? close(false) : setOpen(true))}
      >
        <MessageSquareText size={14} aria-hidden="true" />
        常用评语
      </button>
      {open && position
        ? createPortal(
            <m.div
              ref={popRef}
              className="ui-pop grading-template-pop"
              data-kind={kind}
              style={{ position: "fixed", left: position.left, top: position.top, bottom: position.bottom, width: POP_WIDTH }}
              initial={{ opacity: 0, scale: 0.97, y: position.up ? 4 : -4 }}
              animate={{ opacity: 1, scale: 1, y: 0, transition: { duration: 0.18 } }}
            >
              <div
                ref={listRef}
                id={listId}
                role="listbox"
                tabIndex={-1}
                aria-label={kind === "question" ? "单题常用评语" : "整卷常用评语"}
                aria-activedescendant={activeId}
                className="grading-template-list"
                onKeyDown={onListKeyDown}
              >
                {query.isPending ? <div className="grading-template-empty">正在加载…</div> : null}
                {query.isError ? <div className="grading-template-empty is-error">{describeTemplateError(query.error)}</div> : null}
                {query.isSuccess && items.length === 0 ? <div className="grading-template-empty">还没有常用评语</div> : null}
                {items.map((item, index) => (
                  <div
                    key={item.id ?? `builtin-${index}`}
                    id={`${listId}-${index}`}
                    role="option"
                    aria-selected={index === activeIndex}
                    data-builtin={item.builtin ? "true" : "false"}
                    className={index === activeIndex ? "grading-template-opt is-active" : "grading-template-opt"}
                    onPointerMove={() => setActiveIndex(index)}
                    onClick={() => insert(item)}
                  >
                    <span className="grading-template-text">{item.text}</span>
                    {item.builtin ? <span className="tag grading-template-builtin">预设</span> : null}
                  </div>
                ))}
              </div>
              <div className="grading-template-foot">
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  data-action="manage-templates"
                  onClick={() => {
                    setOpen(false);
                    setManaging(true);
                  }}
                >
                  管理常用评语…
                </button>
              </div>
            </m.div>,
            document.body,
          )
        : null}
      <CommentTemplateManager open={managing} initialKind={kind} onClose={() => setManaging(false)} />
    </>
  );
}
