/**
 * 设置密码对话框：新密码 + 确认新密码（两次输入校验）。两个入口共用同一份表单：
 *  - `ChangePasswordDialog`：用户修改**自己**的密码，多一项「当前密码」（账号菜单里的「修改密码」）；
 *  - `SetPasswordDialog`：管理员给别人**重置**密码，不需要当前密码（管理后台的「重置密码」）。
 *
 * 纯展示：不 import `@jianti/api-client`（`packages/ui/CLAUDE.md`「不取数」），提交动作由调用方注入
 * `onSubmit`，失败时抛 `Error`，`message` 直接展示给用户。密码只存在本组件的局部 state 里：
 * 每次打开清空，关闭 / 卸载清空，不写任何存储。
 */
import { Eye, EyeOff } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { Dialog } from "./Dialog";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, validatePasswordPair } from "./passwordRules";

export interface PasswordSubmit {
  /** 仅 `requireCurrent` 时有值。 */
  currentPassword: string;
  newPassword: string;
}

interface PasswordDialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  /** 是否要求先填「当前密码」（用户改自己的密码时为 true）。 */
  requireCurrent: boolean;
  submitLabel: string;
  /** 成功后在对话框里显示的话。 */
  successMessage: string;
  onSubmit: (input: PasswordSubmit) => Promise<void>;
}

function PasswordDialog({
  open, onClose, title, description, requireCurrent, submitLabel, successMessage, onSubmit,
}: PasswordDialogProps) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const firstRef = useRef<HTMLInputElement>(null);

  // 每次打开都从空白开始；关闭与卸载都清掉输入——密码不留在内存里。
  useEffect(() => {
    if (open) {
      setCurrent("");
      setNext("");
      setConfirm("");
      setShow(false);
      setPending(false);
      setError(null);
      setDone(false);
    }
    return () => {
      setCurrent("");
      setNext("");
      setConfirm("");
    };
  }, [open]);

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (pending) return;
    if (requireCurrent && current.length === 0) return setError("请输入当前密码");
    const problem = validatePasswordPair(next, confirm);
    if (problem) return setError(problem);
    if (requireCurrent && next === current) return setError("新密码不能与当前密码相同");
    setError(null);
    setPending(true);
    try {
      await onSubmit({ currentPassword: current, newPassword: next });
      setCurrent("");
      setNext("");
      setConfirm("");
      setDone(true);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "密码没有修改，请稍后重试");
    } finally {
      setPending(false);
    }
  }

  const type = show ? "text" : "password";
  const formId = "password-dialog-form";

  if (done) {
    return (
      <Dialog
        open={open}
        onClose={onClose}
        title={title}
        size="sm"
        className="password-dialog"
        footer={
          <button type="button" className="btn btn-primary" data-password-done onClick={onClose}>
            完成
          </button>
        }
      >
        <p className="password-done" role="status">
          {successMessage}
        </p>
      </Dialog>
    );
  }

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!pending) onClose();
      }}
      title={title}
      description={description}
      size="sm"
      dismissible={!pending}
      initialFocus={firstRef}
      className="password-dialog"
      footer={
        <>
          <button type="button" className="btn" disabled={pending} onClick={onClose}>
            取消
          </button>
          <button type="submit" form={formId} className="btn btn-primary" disabled={pending}>
            {pending ? "提交中…" : submitLabel}
          </button>
        </>
      }
    >
      <form id={formId} className="password-form" noValidate onSubmit={(event) => void submit(event)}>
        {requireCurrent ? (
          <label className="field">
            <span>当前密码</span>
            <input
              ref={firstRef}
              className="input"
              name="currentPassword"
              type={type}
              autoComplete="current-password"
              value={current}
              maxLength={128}
              onChange={(event) => setCurrent(event.target.value)}
            />
          </label>
        ) : null}
        <label className="field">
          <span>新密码</span>
          <input
            ref={requireCurrent ? undefined : firstRef}
            className="input"
            name="newPassword"
            type={type}
            autoComplete="new-password"
            value={next}
            maxLength={PASSWORD_MAX_LENGTH}
            onChange={(event) => setNext(event.target.value)}
          />
          <small className="field-hint">
            {PASSWORD_MIN_LENGTH}～{PASSWORD_MAX_LENGTH} 位，不能包含空格，其他字符不限
          </small>
        </label>
        <label className="field">
          <span>确认新密码</span>
          <input
            className="input"
            name="confirmPassword"
            type={type}
            autoComplete="new-password"
            value={confirm}
            maxLength={PASSWORD_MAX_LENGTH}
            onChange={(event) => setConfirm(event.target.value)}
          />
        </label>
        <button
          type="button"
          className="password-toggle"
          aria-pressed={show}
          onClick={() => setShow((value) => !value)}
        >
          {show ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
          {show ? "隐藏密码" : "显示密码"}
        </button>
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}

export interface ChangePasswordDialogProps {
  open: boolean;
  onClose: () => void;
  /** 注入：调用修改密码接口。失败抛 `Error`（`message` 为中文原因）。 */
  onSubmit: (input: { currentPassword: string; newPassword: string }) => Promise<void>;
}

/** 用户修改自己的密码：当前密码 + 新密码 + 确认新密码。 */
export function ChangePasswordDialog({ open, onClose, onSubmit }: ChangePasswordDialogProps) {
  return (
    <PasswordDialog
      open={open}
      onClose={onClose}
      title="修改密码"
      description="修改后请用新密码登录。"
      requireCurrent
      submitLabel="修改密码"
      successMessage="密码已修改，下次登录请使用新密码。"
      onSubmit={onSubmit}
    />
  );
}

export interface SetPasswordDialogProps {
  open: boolean;
  onClose: () => void;
  /** 被重置的人，用在说明里，例如「张老师」。 */
  targetName: string;
  /** 注入：调用重置接口，参数是管理员输入的新密码。失败抛 `Error`。 */
  onSubmit: (newPassword: string) => Promise<void>;
}

/** 管理员给别人重置密码：自定义新密码，输入两次校验。 */
export function SetPasswordDialog({ open, onClose, targetName, onSubmit }: SetPasswordDialogProps) {
  return (
    <PasswordDialog
      open={open}
      onClose={onClose}
      title="重置密码"
      description={`为「${targetName}」设置新密码，原密码立即失效。请通过安全渠道把新密码告诉本人。`}
      requireCurrent={false}
      submitLabel="重置密码"
      successMessage={`已重置「${targetName}」的密码。请通过安全渠道告诉本人新密码，系统不会再显示它。`}
      onSubmit={({ newPassword }) => onSubmit(newPassword)}
    />
  );
}
