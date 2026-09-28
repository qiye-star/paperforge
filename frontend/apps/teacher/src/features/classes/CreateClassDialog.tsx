/**
 * 新建班级对话框（docs/rebuild/13 Task 13）：名称、年级、学科、学年。
 *
 * 纯展示 + 回调：提交交给页面（`useCreateClass`），`pending`/`error` 由页面驱动——同 `TeacherProfileDialog` 的分工。
 * 同学年重名的 409 由页面经 `describeCreateClassError` 翻成可读提示，显示在框内（`role="alert"`），不进 Toast。
 * 名称 1~40 字、年级 / 学科 / 学年 1~20 字（契约 §4.1），前端先挡空值与超长，服务端仍是最终裁判。
 */
import { useEffect, useMemo, useState, type FormEvent } from "react";

import { subjects } from "@jianti/domain";
import { Dialog, Select } from "@jianti/ui";
import type { ClassCreateRequest } from "@jianti/api-client";

import { currentSchoolYear, gradeOptions, schoolYearOptions, submitOnEnter } from "./classesModel";

export interface CreateClassDialogProps {
  open: boolean;
  /** 默认年级 / 学科：取顶栏的教学范围。 */
  defaultGrade: string;
  defaultSubject: string;
  pending?: boolean;
  error?: string | null;
  onSubmit: (body: ClassCreateRequest) => void;
  onClose: () => void;
  /** 测试注入「今天」，决定默认学年。 */
  now?: Date;
}

function initialDraft(grade: string, subject: string, now: Date): ClassCreateRequest {
  return { name: "", grade, subject, schoolYear: currentSchoolYear(now) };
}

export function CreateClassDialog({
  open, defaultGrade, defaultSubject, pending = false, error = null, onSubmit, onClose, now,
}: CreateClassDialogProps) {
  const today = useMemo(() => now ?? new Date(), [now]);
  const [draft, setDraft] = useState<ClassCreateRequest>(() => initialDraft(defaultGrade, defaultSubject, today));
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setDraft(initialDraft(defaultGrade, defaultSubject, today));
      setLocalError(null);
    }
  }, [open, defaultGrade, defaultSubject, today]);

  const grades = useMemo(() => gradeOptions(), []);
  const years = useMemo(() => schoolYearOptions(today).map((year) => ({ value: year, label: year })), [today]);
  const subjectOptions = useMemo(() => subjects.map((subject) => ({ value: subject, label: subject })), []);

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
    onSubmit({ ...draft, name });
  }

  const shownError = localError ?? error;

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!pending) onClose();
      }}
      title="新建班级"
      size="sm"
      className="class-form-dialog"
      dismissible={!pending}
      footer={
        <>
          <button type="button" className="btn" disabled={pending} onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn btn-primary" disabled={pending} data-create-class-submit onClick={() => submit()}>
            {pending ? "创建中…" : "创建班级"}
          </button>
        </>
      }
    >
      <form id="create-class-form" className="class-form" onSubmit={submit} onKeyDown={submitOnEnter(submit)} noValidate>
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
            <Select
              variant="field"
              ariaLabel="年级"
              value={draft.grade}
              options={grades}
              onChange={(grade) => setDraft((value) => ({ ...value, grade }))}
            />
          </label>
          <label className="class-field">
            <span>学科</span>
            <Select
              variant="field"
              ariaLabel="学科"
              value={draft.subject}
              options={subjectOptions}
              onChange={(subject) => setDraft((value) => ({ ...value, subject }))}
            />
          </label>
        </div>
        <label className="class-field">
          <span>学年</span>
          <Select
            variant="field"
            ariaLabel="学年"
            value={draft.schoolYear}
            options={years}
            onChange={(schoolYear) => setDraft((value) => ({ ...value, schoolYear }))}
          />
        </label>
        <p className="field-hint">同一学年里班级名称不能重复。建好后你就是这个班的任课老师。</p>
        {shownError ? (
          <p className="field-error" role="alert">
            {shownError}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
