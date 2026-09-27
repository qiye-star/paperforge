/**
 * 卷库页内对话框的外框（照 `settings/shared/ConfirmDialog.tsx`：backdrop + `role="dialog"` + Esc 关闭）。
 * 由调用方**按需挂载**（打开 = 挂上、关闭 = 卸掉），因此：挂载时把焦点交给 `initialFocus`，卸载时把焦点还给
 * 打开前的元素（触发按钮）。不用 `window.prompt` / `window.confirm`（事实 17）。
 */
import { useEffect, useId, useRef, type FormEvent, type ReactNode, type RefObject } from "react";
import { X } from "lucide-react";

export type LibraryDialogFrameProps = {
  title: string;
  pending?: boolean;
  error?: string | null;
  initialFocus: RefObject<HTMLElement | null>;
  submitLabel: string;
  submitDisabled?: boolean;
  onSubmit(): void;
  onCancel(): void;
  children: ReactNode;
};

export function LibraryDialogFrame({
  title,
  pending = false,
  error = null,
  initialFocus,
  submitLabel,
  submitDisabled = false,
  onSubmit,
  onCancel,
  children,
}: LibraryDialogFrameProps) {
  const titleId = useId();
  const cancelRef = useRef(onCancel);
  const pendingRef = useRef(pending);
  useEffect(() => {
    cancelRef.current = onCancel;
    pendingRef.current = pending;
  });

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const target = initialFocus.current;
    target?.focus();
    if (target instanceof HTMLInputElement) target.select();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && !pendingRef.current) cancelRef.current();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (previous?.isConnected) previous.focus();
    };
  }, [initialFocus]);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!pending && !submitDisabled) onSubmit();
  }

  return (
    <div
      className="delete-dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !pending) onCancel();
      }}
    >
      <form className="card delete-dialog paper-library-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} onSubmit={submit}>
        <button className="dialog-close" type="button" aria-label="关闭" disabled={pending} onClick={onCancel}>
          <X size={16} />
        </button>
        <h2 id={titleId}>{title}</h2>
        {children}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="paper-library-dialog-actions">
          <button className="btn" type="button" disabled={pending} onClick={onCancel}>
            取消
          </button>
          <button className="btn btn-primary" type="submit" disabled={pending || submitDisabled}>
            {submitLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
