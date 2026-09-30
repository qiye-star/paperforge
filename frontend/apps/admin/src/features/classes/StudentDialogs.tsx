/**
 * 名册里的两个小对话框（校管）：手工添加学生、关联学生账号。纯展示 + 回调，提交与 pending / error 由详情抽屉驱动。
 * 与教师端同名对话框同一套交互（apps 之间不能互相 import，各写一份）。
 */
import { useEffect, useId, useState, type FormEvent } from "react";

import type { AddClassStudentRequest, ClassStudent, StudentAccount } from "@jianti/api-client";
import { Dialog, Select } from "@jianti/ui";

import { linkableAccounts, submitOnEnter } from "./classesModel";

// ---- 添加学生 --------------------------------------------------------------------------------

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
      description={`加入「${classLabel}」。学号在本校已有档案时，直接把那名学生加进本班。批量添加请用「导入名册」。`}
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
      <form className="class-form" onSubmit={submit} onKeyDown={submitOnEnter(submit)} noValidate>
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

// ---- 关联账号 --------------------------------------------------------------------------------

export interface LinkAccountDialogProps {
  student: ClassStudent | null;
  accounts: readonly StudentAccount[] | undefined;
  accountsLoading?: boolean;
  accountsError?: string | null;
  pending?: boolean;
  error?: string | null;
  onSubmit: (userId: string) => void;
  onClose: () => void;
}

export function LinkAccountDialog({
  student, accounts, accountsLoading = false, accountsError = null, pending = false, error = null, onSubmit, onClose,
}: LinkAccountDialogProps) {
  const labelId = useId();
  const [userId, setUserId] = useState<string | null>(null);

  useEffect(() => {
    if (student) setUserId(null);
  }, [student]);

  const options = linkableAccounts(accounts ?? []).map((account) => ({
    value: account.userId,
    label: account.displayName,
    sub: account.email ?? undefined,
  }));
  const empty = !accountsLoading && !accountsError && options.length === 0;

  return (
    <Dialog
      open={student !== null}
      onClose={() => {
        if (!pending) onClose();
      }}
      title="关联学生账号"
      description={student ? `给「${student.name}」（学号 ${student.studentNo}）关联一个登录账号，关联后学生登录就能看到本班的作业。` : undefined}
      size="sm"
      className="class-form-dialog"
      dismissible={!pending}
      footer={
        <>
          <button type="button" className="btn" disabled={pending} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={pending || !userId}
            data-link-account-submit
            onClick={() => {
              if (userId) onSubmit(userId);
            }}
          >
            {pending ? "关联中…" : "关联"}
          </button>
        </>
      }
    >
      <div className="class-form">
        <div className="class-field">
          <span id={labelId}>学生账号</span>
          <Select
            variant="field"
            labelledBy={labelId}
            ariaLabel="学生账号"
            value={userId}
            options={options}
            placeholder={accountsLoading ? "正在加载账号…" : "选择一个未关联的账号"}
            disabled={accountsLoading || options.length === 0}
            searchable={options.length >= 8 ? "搜索姓名或邮箱" : undefined}
            onChange={setUserId}
          />
        </div>
        {empty ? <p className="field-hint">本校没有未关联的学生账号。可以用「导入名册」的带账号模式批量创建。</p> : null}
        {accountsError ? (
          <p className="field-error" role="alert">
            {accountsError}
          </p>
        ) : null}
        {error ? (
          <p className="field-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
