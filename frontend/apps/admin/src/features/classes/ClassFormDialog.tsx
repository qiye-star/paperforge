/**
 * 新建 / 编辑班级对话框（校管）：名称、年级、学科、学年。纯展示 + 回调，同教师端 `CreateClassDialog` 的分工；
 * 编辑时把当前值回填，提交时只带改过的字段（`ClassUpdateRequest` 全部可选）。
 */
import { useEffect, useMemo, useState, type FormEvent } from "react";

import type { ClassCreateRequest, ClassSummary, ClassUpdateRequest } from "@jianti/api-client";
import { subjects } from "@jianti/domain";
import { Dialog, Select } from "@jianti/ui";

import { currentSchoolYear, gradeOptions, schoolYearOptions, submitOnEnter } from "./classesModel";

export interface ClassFormDialogProps {
  open: boolean;
  /** 传入则是编辑，否则新建。 */
  editing?: ClassSummary | null;
  pending?: boolean;
  error?: string | null;
  onCreate: (body: ClassCreateRequest) => void;
  onUpdate: (patch: ClassUpdateRequest) => void;
  onClose: () => void;
  now?: Date;
}

interface Draft {
  name: string;
  grade: string;
  subject: string;
  schoolYear: string;
}

function initialDraft(editing: ClassSummary | null | undefined, now: Date): Draft {
  if (editing) {
    return { name: editing.name, grade: editing.grade, subject: editing.subject, schoolYear: editing.schoolYear };
  }
  return { name: "", grade: "七年级", subject: "数学", schoolYear: currentSchoolYear(now) };
}

export function ClassFormDialog({ open, editing = null, pending = false, error = null, onCreate, onUpdate, onClose, now }: ClassFormDialogProps) {
  const today = useMemo(() => now ?? new Date(), [now]);
  const [draft, setDraft] = useState<Draft>(() => initialDraft(editing, today));
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setDraft(initialDraft(editing, today));
      setLocalError(null);
    }
  }, [open, editing, today]);

  const grades = useMemo(() => {
    const base = gradeOptions();
    return editing && !base.some((item) => item.value === editing.grade)
      ? [...base, { value: editing.grade, label: editing.grade, group: "其他" }]
      : base;
  }, [editing]);
  const years = useMemo(() => {
    const list = schoolYearOptions(today);
    if (editing && !list.includes(editing.schoolYear)) list.unshift(editing.schoolYear);
    return list.map((year) => ({ value: year, label: year }));
  }, [today, editing]);
  const subjectOptions = useMemo(() => {
    const list: string[] = [...subjects];
    if (editing && !list.includes(editing.subject)) list.push(editing.subject);
    return list.map((subject) => ({ value: subject, label: subject }));
  }, [editing]);

  function submit(event?: FormEvent) {
    event?.preventDefault();
    if (pending) return;
    const name = draft.name.trim();
    if (!name) {
      setLocalError("请填写班级名称");
      return;
    }
    if (name.length > 40) {
      setLocalError("班级名称最多 40 个字");
      return;
    }
    setLocalError(null);
    if (!editing) {
      onCreate({ ...draft, name });
      return;
    }
    const patch: ClassUpdateRequest = {};
    if (name !== editing.name) patch.name = name;
    if (draft.grade !== editing.grade) patch.grade = draft.grade;
    if (draft.subject !== editing.subject) patch.subject = draft.subject;
    if (draft.schoolYear !== editing.schoolYear) patch.schoolYear = draft.schoolYear;
    if (Object.keys(patch).length === 0) {
      onClose();
      return;
    }
    onUpdate(patch);
  }

  const shownError = localError ?? error;
  const title = editing ? "编辑班级" : "新建班级";

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!pending) onClose();
      }}
      title={title}
      size="sm"
      className="class-form-dialog"
      dismissible={!pending}
      footer={
        <>
          <button type="button" className="btn" disabled={pending} onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn btn-primary" disabled={pending} data-class-form-submit onClick={() => submit()}>
            {pending ? "保存中…" : editing ? "保存" : "创建班级"}
          </button>
        </>
      }
    >
      <form className="class-form" onSubmit={submit} onKeyDown={submitOnEnter(submit)} noValidate>
        <label className="class-field">
          <span>班级名称</span>
          <input
            className="input"
            name="name"
            value={draft.name}
            maxLength={40}
            placeholder="如 七年级(2)班"
            onChange={(event) => setDraft((value) => ({ ...value, name: event.target.value }))}
          />
        </label>
        <div className="class-field-row">
          <label className="class-field">
            <span>年级</span>
            <Select variant="field" ariaLabel="年级" value={draft.grade} options={grades} onChange={(grade) => setDraft((value) => ({ ...value, grade }))} />
          </label>
          <label className="class-field">
            <span>学科</span>
            <Select variant="field" ariaLabel="学科" value={draft.subject} options={subjectOptions} onChange={(subject) => setDraft((value) => ({ ...value, subject }))} />
          </label>
        </div>
        <label className="class-field">
          <span>学年</span>
          <Select variant="field" ariaLabel="学年" value={draft.schoolYear} options={years} onChange={(schoolYear) => setDraft((value) => ({ ...value, schoolYear }))} />
        </label>
        <p className="field-hint">
          {editing ? "同一学年里班级名称不能重复。" : "同一学年里班级名称不能重复。建班的人会先成为该班的任课教师，到班级详情里「设置任教教师」时会整体替换。"}
        </p>
        {shownError ? (
          <p className="field-error" role="alert">
            {shownError}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
