/**
 * 起名 / 改名对话框（新建文件夹、重命名文件夹、重命名试卷）。只交出 trim 后的名字，请求由调用方的 hook 发；
 * 名称规则（非法字符、同级重名、长度）以服务端为准，错误经 `describePaperError` 从 `error` 传进来。
 */
import { useRef, useState } from "react";

import { LibraryDialogFrame } from "./LibraryDialogFrame";

export type NameDialogProps = {
  title: string;
  label: string;
  initialValue: string;
  submitLabel: string;
  maxLength: number;
  pending?: boolean;
  error?: string | null;
  onSubmit(value: string): void;
  onCancel(): void;
};

export function NameDialog({
  title,
  label,
  initialValue,
  submitLabel,
  maxLength,
  pending = false,
  error = null,
  onSubmit,
  onCancel,
}: NameDialogProps) {
  const [value, setValue] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement>(null);
  const trimmed = value.trim();

  return (
    <LibraryDialogFrame
      title={title}
      pending={pending}
      error={error}
      initialFocus={inputRef}
      submitLabel={submitLabel}
      submitDisabled={!trimmed}
      onSubmit={() => onSubmit(trimmed)}
      onCancel={onCancel}
    >
      <label className="paper-library-dialog-field">
        <span>{label}</span>
        <input
          ref={inputRef}
          value={value}
          maxLength={maxLength}
          disabled={pending}
          onChange={(event) => setValue(event.target.value)}
        />
      </label>
    </LibraryDialogFrame>
  );
}
