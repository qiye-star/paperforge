/**
 * 09c §4.9：结果反馈（已创建、已移动 N 道、已保存、队列已暂停……）。错误不进这里，仍留在出错的位置（role=alert）。
 * 右下角叠放最多 3 条；进 spring.gentle 从下方 16px；底边一条细线倒计时，鼠标停上去暂停；× 关闭。
 */
import { X } from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { exitTransition, spring } from "./motion";
import { Portal } from "./Portal";
import { StatusMark } from "./StatusMark";

export type ToastKind = "done" | "notice" | "attention";

export interface ToastOptions {
  kind?: ToastKind;
  text: string;
  /** 毫秒，默认 4000。 */
  duration?: number;
}

interface ToastItem {
  id: number;
  kind: ToastKind;
  text: string;
  duration: number;
}

const KIND_LABEL: Record<ToastKind, string> = { done: "已完成", notice: "提示", attention: "需要处理" };
const ToastContext = createContext<((options: ToastOptions) => void) | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const dismiss = useCallback((id: number) => setItems((list) => list.filter((item) => item.id !== id)), []);
  const toast = useCallback((options: ToastOptions) => {
    const item: ToastItem = { id: nextId.current++, kind: options.kind ?? "done", text: options.text, duration: options.duration ?? 4000 };
    setItems((list) => [...list, item].slice(-3));
  }, []);
  return (
    <ToastContext.Provider value={toast}>
      {children}
      <Portal>
        <div className="ui-toasts" role="status" aria-live="polite">
          <AnimatePresence initial={false}>
            {items.map((item) => <ToastCard key={item.id} item={item} onDismiss={dismiss} />)}
          </AnimatePresence>
        </div>
      </Portal>
    </ToastContext.Provider>
  );
}

function ToastCard({ item, onDismiss }: { item: ToastItem; onDismiss: (id: number) => void }) {
  // 悬停和键盘焦点（比如 Tab 到关闭键）分开记，只要占了一样就暂停——避免鼠标移开时把还聚焦着的
  // 计时器提前恢复，或者反过来。
  const [hovering, setHovering] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovering || focused;
  const remaining = useRef(item.duration);
  useEffect(() => {
    if (paused) return;
    const startedAt = Date.now();
    const timer = setTimeout(() => onDismiss(item.id), remaining.current);
    return () => {
      clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (Date.now() - startedAt));
    };
  }, [paused, item.id, onDismiss]);
  return (
    <m.div
      layout
      className={`ui-toast ${item.kind}`}
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0, transition: spring.gentle }}
      exit={{ opacity: 0, transition: exitTransition.fade }}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      <StatusMark kind={item.kind} label={KIND_LABEL[item.kind]} size={16} />
      <span className="ui-toast-text">{item.text}</span>
      <button type="button" className="ui-icon-btn" aria-label="关闭提示" onClick={() => onDismiss(item.id)}>
        <X size={14} aria-hidden="true" />
      </button>
      <i className="ui-toast-life" aria-hidden="true" style={{ animationDuration: `${item.duration}ms`, animationPlayState: paused ? "paused" : "running" }} />
    </m.div>
  );
}

export function useToast(): (options: ToastOptions) => void {
  const toast = useContext(ToastContext);
  if (!toast) throw new Error("useToast 需要外层的 <ToastProvider>（应用在 main.tsx 里包了 <UiProviders>；测试用 createUiMount）");
  return toast;
}
