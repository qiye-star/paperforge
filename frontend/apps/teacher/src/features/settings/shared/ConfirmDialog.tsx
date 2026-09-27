/**
 * 通用二次确认弹窗，复用旧的 `.delete-dialog-*` 骨架（`@jianti/ui` 没有通用 `<Dialog>`）。
 * 模型配置的删除在用，用量页之后也可以直接拿去用。
 */
import { useEffect, useId, useRef, type ReactNode } from "react";
import { AlertTriangle, LoaderCircle, X } from "lucide-react";

import "./shared.css";

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description?: ReactNode;
  /** 灰底提示条（如「历史用量会保留」）。 */
  note?: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: "danger" | "default";
  pending?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  note,
  confirmLabel,
  cancelLabel = "取消",
  tone = "default",
  pending = false,
  error = null,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    // 默认焦点落在「取消」上：危险操作不该被一次回车确认。
    cancelRef.current?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && !pending) onCancel();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, pending, onCancel]);

  if (!open) return null;

  return (
    <div
      className="delete-dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !pending) onCancel();
      }}
    >
      <div className="card delete-dialog confirm-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <button className="dialog-close" type="button" aria-label="关闭" disabled={pending} onClick={onCancel}>
          <X size={16} />
        </button>
        {tone === "danger" && (
          <span className="dialog-icon" aria-hidden="true">
            <AlertTriangle size={20} />
          </span>
        )}
        <h2 id={titleId}>{title}</h2>
        {description && <div className="confirm-dialog-description">{description}</div>}
        {note && <p className="delete-warning">{note}</p>}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="confirm-dialog-actions">
          <button ref={cancelRef} className="btn" type="button" disabled={pending} onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            className={`btn ${tone === "danger" ? "btn-danger-soft" : "btn-primary"}`}
            type="button"
            disabled={pending}
            onClick={onConfirm}
          >
            {pending && <LoaderCircle className="spin" size={14} />}
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
