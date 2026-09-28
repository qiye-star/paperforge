/**
 * 09c §4.8（决策 51）：对话框。portal 到 body；role=dialog aria-modal；焦点锁在框内、关后回到打开前的元素；
 * 打开时锁住背后滚动；遮罩淡入 180ms，面板 spring.gentle 从 .96 + y 8 到 1；退出 140ms。
 * 退场期间（useIsPresent 为假）焦点锁、滚动锁、Esc 都已解除，遮罩不再挡点击（规则 5：不挡操作）。
 */
import { X } from "lucide-react";
import { AnimatePresence, m, useIsPresent, useReducedMotion } from "motion/react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";

import { useLayer } from "./layerStack";
import { LoopMark } from "./LoopMark";
import { dur, exitTransition, spring } from "./motion";
import { Portal } from "./Portal";
import { focusableIn, useFocusTrap } from "./useFocusTrap";
import { useScrollLock } from "./useScrollLock";

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children?: ReactNode;
  footer?: ReactNode;
  size?: "sm" | "md" | "lg";
  initialFocus?: RefObject<HTMLElement | null>;
  /** 默认 true：Esc 与点遮罩关闭。 */
  dismissible?: boolean;
  className?: string;
  role?: "dialog" | "alertdialog";
  hideClose?: boolean;
}

export function Dialog(props: DialogProps) {
  return (
    <Portal>
      <AnimatePresence>{props.open ? <DialogLayer key="dialog" {...props} /> : null}</AnimatePresence>
    </Portal>
  );
}

function DialogLayer({
  onClose, title, description, children, footer, size = "md", initialFocus,
  dismissible = true, className, role = "dialog", hideClose = false,
}: DialogProps) {
  const present = useIsPresent();
  const reduce = useReducedMotion();
  const titleId = useId();
  const descriptionId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const isTop = useLayer(present);
  useScrollLock(present);
  // 没给 initialFocus 时，默认焦点落在内容区（.ui-dialog-body）的第一个可聚焦元素，其次是操作区
  // （.ui-dialog-foot，比如只有按钮、没有正文的确认框），都找不到就让 useFocusTrap 自己退回容器。
  const defaultInitialFocus = useMemo<RefObject<HTMLElement | null>>(
    () => ({
      get current() {
        const root = panelRef.current;
        if (!root) return null;
        const body = root.querySelector<HTMLElement>(".ui-dialog-body");
        const bodyTarget = body ? focusableIn(body)[0] : undefined;
        if (bodyTarget) return bodyTarget;
        const foot = root.querySelector<HTMLElement>(".ui-dialog-foot");
        const footTarget = foot ? focusableIn(foot)[0] : undefined;
        return footTarget ?? null;
      },
    }),
    [],
  );
  useFocusTrap(panelRef, present, { initialFocus: initialFocus ?? defaultInitialFocus, isTop });

  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  });
  useEffect(() => {
    if (!present || !dismissible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && isTop()) {
        event.preventDefault();
        closeRef.current();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [present, dismissible, isTop]);

  return (
    <div className="ui-layer" style={present ? undefined : { pointerEvents: "none" }}>
      <m.div
        className="ui-scrim"
        aria-hidden="true"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1, transition: { duration: dur.d2 } }}
        exit={{ opacity: 0, transition: exitTransition.dialog }}
        onClick={dismissible ? onClose : undefined}
      />
      <m.div
        ref={panelRef}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        tabIndex={-1}
        className={["ui-dialog", `ui-dialog-${size}`, className].filter(Boolean).join(" ")}
        initial={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0, transition: reduce ? { duration: 0.1 } : spring.gentle }}
        exit={{ opacity: 0, scale: reduce ? 1 : 0.98, transition: exitTransition.dialog }}
      >
        <header className="ui-dialog-head">
          <h2 id={titleId}>{title}</h2>
          {hideClose ? null : (
            <button type="button" className="ui-icon-btn" aria-label="关闭" onClick={onClose}>
              <X size={16} aria-hidden="true" />
            </button>
          )}
        </header>
        {description ? <p id={descriptionId} className="ui-dialog-desc">{description}</p> : null}
        {children !== undefined && children !== null ? <div className="ui-dialog-body">{children}</div> : null}
        {footer ? <footer className="ui-dialog-foot">{footer}</footer> : null}
      </m.div>
    </div>
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  /** 支持换行（white-space: pre-line）。 */
  message?: string;
  /** 灰底提示条（如「历史用量会保留」）。 */
  note?: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  /** danger：确认键朱红实底（危险操作例外，决策 46）。 */
  tone?: "primary" | "danger";
  pending?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
  className?: string;
}

export function ConfirmDialog({
  open, title, message, note, confirmLabel, cancelLabel = "取消", tone = "primary",
  pending = false, error = null, onConfirm, onCancel, className,
}: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  // pending 时取消/确认键都 disabled；disabled 元素调 focus() 是空操作，直接把它当 initialFocus 会让焦点
  // 落空。这里给个 current 是 getter 的引用：目标被禁用时返回 null，Dialog 的兜底顺序就会接着退到内容区、
  // 操作区，最后是面板本身（tabIndex=-1）。
  const primaryFocus = useMemo<RefObject<HTMLElement | null>>(
    () => ({
      get current() {
        const target = (tone === "danger" ? cancelRef : confirmRef).current;
        return target && !target.disabled ? target : null;
      },
    }),
    [tone],
  );
  return (
    <Dialog
      open={open}
      onClose={onCancel}
      title={title}
      size="sm"
      role="alertdialog"
      hideClose
      dismissible={!pending}
      initialFocus={primaryFocus}
      className={["ui-confirm", className].filter(Boolean).join(" ")}
      footer={
        <>
          <button ref={cancelRef} type="button" className="btn" data-dialog-cancel disabled={pending} onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            ref={confirmRef}
            type="button"
            className={tone === "danger" ? "btn btn-danger-solid" : "btn btn-primary"}
            data-dialog-confirm
            disabled={pending}
            onClick={onConfirm}
          >
            {pending ? <LoopMark size={16} animated tone="current" /> : null}
            {confirmLabel}
          </button>
        </>
      }
    >
      {message ? <p className="ui-confirm-message">{message}</p> : null}
      {note ? <div className="ui-confirm-note">{note}</div> : null}
      {error ? <p className="error" role="alert">{error}</p> : null}
    </Dialog>
  );
}

export interface PromptDialogProps {
  open: boolean;
  title: string;
  label: string;
  defaultValue?: string;
  placeholder?: string;
  maxLength?: number;
  validate?: (value: string) => string | null;
  confirmLabel: string;
  cancelLabel?: string;
  /** 默认 true：内容只有空白时确认键禁用（等价原来 `if (!name.trim()) return`）。 */
  required?: boolean;
  onSubmit: (value: string) => void;
  onCancel: () => void;
  className?: string;
}

export function PromptDialog({
  open, title, label, defaultValue = "", placeholder, maxLength, validate, confirmLabel,
  cancelLabel = "取消", required = true, onSubmit, onCancel, className,
}: PromptDialogProps) {
  const formId = useId();
  const errorId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(defaultValue);
  const [error, setError] = useState<string | null>(null);
  // 每次打开都从默认值重新开始（渲染期同步重置）。
  const [openedFor, setOpenedFor] = useState(false);
  if (open && !openedFor) {
    setOpenedFor(true);
    setValue(defaultValue);
    setError(null);
  }
  if (!open && openedFor) setOpenedFor(false);

  const blank = required && value.trim() === "";

  function submit() {
    if (blank) return;
    const problem = validate?.(value) ?? null;
    if (problem) {
      setError(problem);
      return;
    }
    onSubmit(value);
  }

  return (
    <Dialog
      open={open}
      onClose={onCancel}
      title={title}
      size="sm"
      hideClose
      initialFocus={inputRef}
      className={["ui-prompt", className].filter(Boolean).join(" ")}
      footer={
        <>
          <button type="button" className="btn" data-dialog-cancel onClick={onCancel}>{cancelLabel}</button>
          <button type="submit" form={formId} className="btn btn-primary" data-dialog-confirm disabled={blank}>{confirmLabel}</button>
        </>
      }
    >
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <label className="field">
          <span>{label}</span>
          <input
            ref={inputRef}
            className="input"
            data-dialog-input
            value={value}
            placeholder={placeholder}
            maxLength={maxLength}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => {
              setValue(event.target.value);
              setError(null);
            }}
          />
        </label>
        {error ? <p id={errorId} className="field-error" role="alert">{error}</p> : null}
      </form>
    </Dialog>
  );
}
