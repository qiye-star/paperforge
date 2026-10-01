/**
 * 绑定 / 修改 / 解绑学生账号的邮箱（校管 / 任教教师）。学生通常没有邮箱，开通账号时系统用占位邮箱顶着；
 * 管理员可以在这里换成学生自己的真实邮箱——绑定后学生既能用用户名、也能用邮箱登录。
 * 解绑 = 换回系统占位邮箱（学生仍可用用户名登录）。提交与错误文案由页面注入，这里只管表单。
 */
import { useEffect, useRef, useState, type FormEvent } from "react";

import type { ClassStudent } from "@jianti/api-client";
import { Dialog } from "@jianti/ui";

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const PLACEHOLDER_DOMAIN = "@student.invalid";

export interface StudentEmailDialogProps {
  /** null = 关闭。 */
  student: ClassStudent | null;
  /** 页面注入；`null` = 解绑。失败时抛出。 */
  save: (studentId: string, email: string | null) => Promise<unknown>;
  describeError: (err: unknown) => string;
  /** 保存成功（含解绑）后调用，页面据此提示。 */
  onSaved?: (student: ClassStudent, email: string | null) => void;
  onClose: () => void;
}

export function StudentEmailDialog({ student, save, describeError, onSaved, onClose }: StudentEmailDialogProps) {
  const current = student?.account?.email ?? null;
  const [email, setEmail] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (student) {
      setEmail(student.account?.email ?? "");
      setError(null);
      setPending(false);
    }
  }, [student]);

  async function run(next: string | null) {
    if (!student || pending) return;
    setError(null);
    setPending(true);
    try {
      await save(student.id, next);
      onSaved?.(student, next);
      onClose();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setPending(false);
    }
  }

  function submit(event?: FormEvent) {
    event?.preventDefault();
    const trimmed = email.trim();
    if (!EMAIL_PATTERN.test(trimmed)) return setError("请填写有效的邮箱，如 name@example.com");
    if (trimmed.toLowerCase().endsWith(PLACEHOLDER_DOMAIN)) return setError("不能使用系统占位邮箱，请填学生自己的邮箱");
    if (trimmed === current) return setError("邮箱没有变化");
    void run(trimmed);
  }

  return (
    <Dialog
      open={student !== null}
      onClose={() => {
        if (!pending) onClose();
      }}
      title={current ? "修改学生邮箱" : "绑定学生邮箱"}
      description={
        student
          ? `给「${student.name}」（学号 ${student.studentNo}）的登录账号设置邮箱。绑定后学生可以用邮箱或用户名登录。`
          : undefined
      }
      size="sm"
      className="class-form-dialog"
      dismissible={!pending}
      initialFocus={inputRef}
      footer={
        <>
          {current ? (
            <button type="button" className="btn btn-danger-soft student-email-unbind" disabled={pending} data-unbind-email onClick={() => void run(null)}>
              解除绑定
            </button>
          ) : null}
          <button type="button" className="btn" disabled={pending} onClick={onClose}>
            取消
          </button>
          <button type="submit" form="student-email-form" className="btn btn-primary" disabled={pending} data-save-email>
            {pending ? "保存中…" : "保存"}
          </button>
        </>
      }
    >
      <form id="student-email-form" className="class-form" noValidate onSubmit={submit}>
        <label className="class-field">
          <span>邮箱</span>
          <input
            ref={inputRef}
            className="input"
            name="email"
            type="email"
            maxLength={254}
            autoComplete="off"
            placeholder="name@example.com"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </label>
        {current ? <p className="field-hint">当前绑定：{current}。解除绑定后学生只能用用户名登录。</p> : null}
        {error ? (
          <p className="field-error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
