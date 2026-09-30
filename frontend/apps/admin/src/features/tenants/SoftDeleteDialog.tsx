/**
 * 软删除租户的二次确认：必须逐字输入租户名称，确认键才可点（服务端另有 `tenant_name_mismatch` 兜底）。
 * 文案说清 90 天保留：删除 ≠ 立即清除数据。危险操作的确认键用 `btn-danger-solid`（09c 决策 46 的危险例外，
 * 与「需要人处理」的红圈无关）。
 */
import { useEffect, useRef, useState } from "react";

import { Dialog } from "@jianti/ui";

import { nameConfirmed, RESTORE_WINDOW_DAYS } from "./tenantsModel";

export interface SoftDeleteDialogProps {
  open: boolean;
  tenantName: string;
  pending?: boolean;
  error?: string | null;
  onConfirm: (confirmName: string) => void;
  onCancel: () => void;
}

export function SoftDeleteDialog({ open, tenantName, pending = false, error = null, onConfirm, onCancel }: SoftDeleteDialogProps) {
  const [typed, setTyped] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) setTyped("");
  }, [open, tenantName]);

  const matched = nameConfirmed(typed, tenantName);

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!pending) onCancel();
      }}
      title="删除租户"
      size="sm"
      role="alertdialog"
      hideClose
      dismissible={!pending}
      initialFocus={inputRef}
      className="tenant-dialog"
      footer={
        <>
          <button type="button" className="btn" data-dialog-cancel disabled={pending} onClick={onCancel}>
            取消
          </button>
          <button
            type="submit"
            form="soft-delete-form"
            className="btn btn-danger-solid"
            data-dialog-confirm
            disabled={pending || !matched}
          >
            {pending ? "删除中…" : "删除租户"}
          </button>
        </>
      }
    >
      <p className="tenant-delete-copy">
        删除「{tenantName}」后，这个租户会立即停用，全部用户无法登录。数据会保留 {RESTORE_WINDOW_DAYS} 天，期间可以在租户列表里点「恢复」找回；
        超过 {RESTORE_WINDOW_DAYS} 天后数据会被永久清理，无法找回。
      </p>
      <form
        id="soft-delete-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (matched && !pending) onConfirm(typed);
        }}
      >
        <label className="field">
          <span>请输入租户名称「{tenantName}」以确认</span>
          <input
            ref={inputRef}
            className="input"
            data-dialog-input
            autoComplete="off"
            value={typed}
            placeholder={tenantName}
            onChange={(event) => setTyped(event.target.value)}
          />
        </label>
      </form>
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}
