/**
 * 添加学生对话框（docs/rebuild/13 Task 13）：学号、姓名、座号（可选）。
 *
 * 服务端按 `(学校, 学号)` 找已有的学生档案：有就直接加入本班（同名），没有就新建。R30 收紧后撞上 409 / 404 的
 * 可读提示由页面经 `describeAddStudentError` 给出，显示在框内。纯展示 + 回调，同 `CreateClassDialog`。
 */
import { useEffect, useState, type FormEvent } from "react";

import { Dialog } from "@jianti/ui";
import type { AddClassStudentRequest } from "@jianti/api-client";

import { submitOnEnter } from "./classesModel";

export interface AddStudentDialogProps {
  open: boolean;
  classLabel: string;
  pending?: boolean;
  error?: string | null;
  onSubmit: (body: AddClassStudentRequest) => void;
  onClose: () => void;
}

interface Draft {
  studentNo: string;
  name: string;
  seatNumber: string;
}

const EMPTY: Draft = { studentNo: "", name: "", seatNumber: "" };

function validate(draft: Draft): string | null {
  if (!draft.studentNo.trim()) return "请填写学号";
  if (!draft.name.trim()) return "请填写姓名";
  if (draft.studentNo.trim().length > 40) return "学号最多 40 个字符";
  if (draft.name.trim().length > 40) return "姓名最多 40 个字";
  if (draft.seatNumber.trim().length > 10) return "座号最多 10 个字符";
  return null;
}

export function AddStudentDialog({ open, classLabel, pending = false, error = null, onSubmit, onClose }: AddStudentDialogProps) {
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setDraft(EMPTY);
      setLocalError(null);
    }
  }, [open]);

  function submit(event?: FormEvent) {
    event?.preventDefault();
    if (pending) return;
    const problem = validate(draft);
    setLocalError(problem);
    if (problem) return;
    const seat = draft.seatNumber.trim();
    onSubmit({ studentNo: draft.studentNo.trim(), name: draft.name.trim(), seatNumber: seat ? seat : null });
  }

  const field = (key: keyof Draft) => ({
    value: draft[key],
    onChange: (event: { target: { value: string } }) => setDraft((value) => ({ ...value, [key]: event.target.value })),
  });

  const shownError = localError ?? error;

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!pending) onClose();
      }}
      title="添加学生"
      description={`加入「${classLabel}」。学号在本校已有档案时，直接把那名学生加进本班。`}
      size="sm"
      className="class-form-dialog"
      dismissible={!pending}
      footer={
        <>
          <button type="button" className="btn" disabled={pending} onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn btn-primary" disabled={pending} data-add-student-submit onClick={() => submit()}>
            {pending ? "添加中…" : "添加"}
          </button>
        </>
      }
    >
      <form id="add-student-form" className="class-form" onSubmit={submit} onKeyDown={submitOnEnter(submit)} noValidate>
        <div className="class-field-row">
          <label className="class-field">
            <span>学号</span>
            <input className="input" name="studentNo" maxLength={40} placeholder="如 0901" {...field("studentNo")} />
          </label>
          <label className="class-field">
            <span>姓名</span>
            <input className="input" name="name" maxLength={40} {...field("name")} />
          </label>
        </div>
        <label className="class-field class-field-short">
          <span>座号（可不填）</span>
          <input className="input" name="seatNumber" maxLength={10} {...field("seatNumber")} />
        </label>
        {shownError ? (
          <p className="field-error" role="alert">
            {shownError}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
