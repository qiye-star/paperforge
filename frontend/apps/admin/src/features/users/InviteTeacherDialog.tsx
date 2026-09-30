/**
 * 邀请教师 / 管理员对话框（docs/rebuild/14 §3.1）：邮箱 + 角色 → 建邀请并在账号服务里建号。
 *
 * **一次性初始密码**：成功后切到结果视图，用共享的 `OneTimeSecretPanel` 显示初始密码与登录链接，写明「仅显示一次」。
 * 密码只存在这个组件的局部 state 里——不进 query 缓存（`useCreateSchoolInvitation` 的 `gcTime` 为 0）、
 * 不写任何存储；密码显示期间 `useOneTimeSecretGuard` 让 Esc / 点遮罩 / × 都不能关，只能点「我已保存，关闭」；关闭与卸载都清空。
 */
import { useEffect, useRef, useState, type FormEvent } from "react";

import type { SchoolInvitationCreated, SchoolInvitationCreateRequest } from "@jianti/api-client";
import { Dialog, OneTimeSecretPanel, SegmentedControl, useOneTimeSecretGuard } from "@jianti/ui";

import { describeSchoolMemberError } from "./schoolErrors";
import { schoolRoleLabel } from "./schoolUsersModel";

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const ROLE_OPTIONS = [
  { value: "teacher" as const, label: "教师" },
  { value: "school_admin" as const, label: "学校管理员" },
];

export interface InviteTeacherDialogProps {
  open: boolean;
  onClose: () => void;
  /** 页面注入（`useCreateSchoolInvitation().mutateAsync`）。 */
  create: (body: SchoolInvitationCreateRequest) => Promise<SchoolInvitationCreated>;
}

export function InviteTeacherDialog({ open, onClose, create }: InviteTeacherDialogProps) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"teacher" | "school_admin">("teacher");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SchoolInvitationCreated | null>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const secret = result?.initialPassword ?? null;
  const guard = useOneTimeSecretGuard(secret !== null, onClose);

  // 每次打开都从空白开始；关闭与卸载都清掉结果——初始密码不留在内存里。
  useEffect(() => {
    if (open) {
      setEmail("");
      setRole("teacher");
      setPending(false);
      setError(null);
    }
    setResult(null);
    return () => setResult(null);
  }, [open]);

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (pending) return;
    const trimmed = email.trim();
    if (!EMAIL_PATTERN.test(trimmed)) return setError("请填写有效的邮箱");
    setError(null);
    setPending(true);
    try {
      setResult(await create({ email: trimmed, role }));
    } catch (err) {
      setError(describeSchoolMemberError(err));
    } finally {
      setPending(false);
    }
  }

  if (result) {
    return (
      <Dialog
        open={open}
        title="邀请已发出"
        size="md"
        className="invite-dialog"
        {...(secret !== null ? guard : { onClose })}
        footer={
          secret === null ? (
            <button type="button" className="btn btn-primary" data-invite-close onClick={onClose}>
              关闭
            </button>
          ) : undefined
        }
      >
        <p className="invite-lead">
          已邀请 {result.invitation.email} 加入本校，身份是{schoolRoleLabel(result.invitation.role)}。
        </p>
        {secret !== null ? (
          <OneTimeSecretPanel label="初始密码" secret={secret} loginUrl={result.loginUrl} onAcknowledge={onClose} />
        ) : (
          <>
            <p className="muted">没有生成初始密码：该邮箱的账号已存在，请让对方使用原密码登录。</p>
            <p className="invite-lead">
              登录地址：
              <a href={result.loginUrl} target="_blank" rel="noreferrer">
                {result.loginUrl}
              </a>
            </p>
          </>
        )}
      </Dialog>
    );
  }

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!pending) onClose();
      }}
      title="邀请教师"
      description="会在账号服务里为对方建号，并一次性给出初始密码。"
      size="sm"
      dismissible={!pending}
      initialFocus={emailRef}
      className="invite-dialog"
      footer={
        <>
          <button type="button" className="btn" disabled={pending} onClick={onClose}>
            取消
          </button>
          <button type="submit" form="invite-teacher-form" className="btn btn-primary" disabled={pending}>
            {pending ? "发送中…" : "发出邀请"}
          </button>
        </>
      }
    >
      <form id="invite-teacher-form" className="invite-form" noValidate onSubmit={(event) => void submit(event)}>
        <label className="field">
          <span>邮箱</span>
          <input
            ref={emailRef}
            className="input"
            name="email"
            type="email"
            value={email}
            maxLength={254}
            placeholder="teacher@school.example"
            onChange={(event) => setEmail(event.target.value)}
          />
        </label>
        <div className="field">
          <span>身份</span>
          <SegmentedControl id="invite-role" ariaLabel="邀请身份" role="radiogroup" value={role} onChange={setRole} options={ROLE_OPTIONS} />
        </div>
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
