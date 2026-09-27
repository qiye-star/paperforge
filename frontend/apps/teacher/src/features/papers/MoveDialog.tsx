/**
 * 「移动到…」对话框（试卷与文件夹共用）：目标列表由调用方给（试卷 = 未归档 + 各文件夹完整路径；
 * 文件夹 = 根目录 + 排除自身与子孙后的文件夹），`id: null` = 移到根。只交出选定的目标。
 */
import { useRef, useState } from "react";

import { LibraryDialogFrame } from "./LibraryDialogFrame";

export type MoveTarget = { id: string | null; label: string };

export type MoveDialogProps = {
  title: string;
  options: readonly MoveTarget[];
  currentId: string | null;
  pending?: boolean;
  error?: string | null;
  onSubmit(targetId: string | null): void;
  onCancel(): void;
};

export function MoveDialog({ title, options, currentId, pending = false, error = null, onSubmit, onCancel }: MoveDialogProps) {
  const [value, setValue] = useState(currentId ?? "");
  const selectRef = useRef<HTMLSelectElement>(null);

  return (
    <LibraryDialogFrame
      title={title}
      pending={pending}
      error={error}
      initialFocus={selectRef}
      submitLabel="移动"
      submitDisabled={value === (currentId ?? "")}
      onSubmit={() => onSubmit(value || null)}
      onCancel={onCancel}
    >
      <label className="paper-library-dialog-field">
        <span>移动到</span>
        <select ref={selectRef} value={value} disabled={pending} onChange={(event) => setValue(event.target.value)}>
          {options.map((option) => (
            <option key={option.id ?? ""} value={option.id ?? ""}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
    </LibraryDialogFrame>
  );
}
