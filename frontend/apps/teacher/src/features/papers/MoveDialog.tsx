/**
 * 「移动到…」对话框（试卷与文件夹共用）：目标列表由调用方给（试卷 = 未归档 + 各文件夹完整路径；
 * 文件夹 = 根目录 + 排除自身与子孙后的文件夹），`id: null` = 移到根。只交出选定的目标。
 */
import { useId, useMemo, useRef, useState, type RefObject } from "react";
import { Select } from "@jianti/ui";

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
  const labelId = useId();
  const fieldRef = useRef<HTMLDivElement>(null);
  // `Select` 不转发 ref：初始焦点给它的触发按钮。
  const selectRef = useMemo<RefObject<HTMLElement | null>>(
    () => ({
      get current() {
        return fieldRef.current?.querySelector<HTMLElement>('button[aria-haspopup="listbox"]') ?? null;
      },
    }),
    [],
  );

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
      <div className="paper-library-dialog-field" ref={fieldRef}>
        <span id={labelId}>移动到</span>
        <Select
          labelledBy={labelId}
          value={value}
          disabled={pending}
          onChange={setValue}
          options={options.map((option) => ({ value: option.id ?? "", label: option.label }))}
        />
      </div>
    </LibraryDialogFrame>
  );
}
