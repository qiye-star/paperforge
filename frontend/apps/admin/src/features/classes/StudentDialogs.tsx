/**
 * 名册里的两个小对话框（校管）：手工添加学生、关联学生账号。添加学生自带 pending / error / 一次性密码结果视图；关联账号仍是纯展示 + 回调。
 * 与教师端同名对话框同一套交互（apps 之间不能互相 import，各写一份）。
 */
import { useEffect, useId, useState, type FormEvent } from "react";

import type { AddClassStudentRequest, AddedClassStudent, ClassStudent, StudentAccount } from "@jianti/api-client";
import { Dialog, OneTimeSecretPanel, Select, useOneTimeSecretGuard } from "@jianti/ui";

import { linkableAccounts, submitOnEnter } from "./classesModel";

// ---- 添加学生 --------------------------------------------------------------------------------

/** 用户名规则与后端 `jianti_domains.identity.accounts.USERNAME_PATTERN` 一致。 */
export const USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{2,31}$/;
export const USERNAME_HINT = "3～32 位，字母或数字开头，可含字母、数字、下划线、点和短横线";

export interface AddStudentDialogProps {
  open: boolean;
  classLabel: string;
  /** 页面注入（`useAddClassStudent().mutateAsync`）；失败时抛出，由页面的错误文案函数转成中文。 */
  create: (body: AddClassStudentRequest) => Promise<AddedClassStudent>;
  describeError: (err: unknown) => string;
  /** 学生已加入班级（无论是否开通了账号）；页面在这里提示成功。 */
  onCreated?: (student: AddedClassStudent) => void;
  onClose: () => void;
}

interface Draft {
  studentNo: string;
  name: string;
  seatNumber: string;
  username: string;
}
const EMPTY: Draft = { studentNo: "", name: "", seatNumber: "", username: "" };

function validate(draft: Draft): string | null {
  if (!draft.studentNo.trim()) return "请填写学号";
  if (!draft.name.trim()) return "请填写姓名";
  if (draft.studentNo.trim().length > 40) return "学号最多 40 个字符";
  if (draft.name.trim().length > 40) return "姓名最多 40 个字";
  if (draft.seatNumber.trim().length > 10) return "座号最多 10 个字符";
  const username = draft.username.trim();
  if (username && !USERNAME_PATTERN.test(username)) return `用户名不符合要求：${USERNAME_HINT}`;
  return null;
}

/** 学生登录入口：学生端挂在 `/student/` 下。 */
function studentLoginUrl(): string {
  return `${window.location.origin}/student/`;
}

/**
 * 添加学生。填了「登录用户名」就同时开通登录账号：成功后切到结果视图，用共享的 `OneTimeSecretPanel` 显示
 * 用户名与系统生成的初始密码（仅显示一次）。密码只存在这个组件的局部 state 里——不进 query 缓存
 * （`useAddClassStudent` 的 `gcTime` 为 0）、不写存储；显示期间 Esc / 点遮罩 / × 都不能关，只能点「我已保存，关闭」。
 */
export function AddStudentDialog({ open, classLabel, create, describeError, onCreated, onClose }: AddStudentDialogProps) {
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [localError, setLocalError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<AddedClassStudent | null>(null);
  const secret = result?.initialPassword ?? null;
  const guard = useOneTimeSecretGuard(secret !== null, onClose);

  // 每次打开都从空白开始；关闭与卸载都清掉结果——初始密码不留在内存里。
  useEffect(() => {
    if (open) {
      setDraft(EMPTY);
      setLocalError(null);
      setPending(false);
    }
    setResult(null);
    return () => setResult(null);
  }, [open]);

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (pending) return;
    const problem = validate(draft);
    setLocalError(problem);
    if (problem) return;
    const seat = draft.seatNumber.trim();
    const username = draft.username.trim();
    setPending(true);
    try {
      const created = await create({
        studentNo: draft.studentNo.trim(),
        name: draft.name.trim(),
        seatNumber: seat ? seat : null,
        ...(username ? { username } : {}),
      });
      onCreated?.(created);
      if (created.initialPassword) setResult(created);
      else onClose();
    } catch (err) {
      setLocalError(describeError(err));
    } finally {
      setPending(false);
    }
  }

  const field = (key: keyof Draft) => ({
    value: draft[key],
    onChange: (event: { target: { value: string } }) => setDraft((value) => ({ ...value, [key]: event.target.value })),
  });

  if (result && secret !== null) {
    return (
      <Dialog open={open} title="学生已添加，账号已开通" size="md" className="class-form-dialog" {...guard}>
        <div className="class-form">
          <p className="class-account-lead">
            已把 <b>{result.name}</b>（学号 {result.studentNo}）加入「{classLabel}」。请把下面的登录信息交给学生，登录后建议学生点右上角「修改密码」。
          </p>
          <p className="class-account-username">
            登录用户名：<code data-new-username>{result.username}</code>
          </p>
          <OneTimeSecretPanel label="初始密码" secret={secret} loginUrl={studentLoginUrl()} onAcknowledge={onClose} />
        </div>
      </Dialog>
    );
  }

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
          <button type="button" className="btn btn-primary" disabled={pending} data-add-student-submit onClick={() => void submit()}>
            {pending ? "添加中…" : "添加"}
          </button>
        </>
      }
    >
      <form className="class-form" onSubmit={(event) => void submit(event)} onKeyDown={submitOnEnter(() => void submit())} noValidate>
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
        <label className="class-field">
          <span>登录用户名（可不填）</span>
          <input
            className="input"
            name="username"
            maxLength={32}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="如 zhangsan2026"
            {...field("username")}
          />
          <small className="field-hint">填写后会同时开通登录账号，并自动生成初始密码（仅显示一次）。{USERNAME_HINT}。不填则只加入名册，之后可以再关联账号。</small>
        </label>
        {localError ? (
          <p className="field-error" role="alert">
            {localError}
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
