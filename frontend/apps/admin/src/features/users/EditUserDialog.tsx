/**
 * 运营修改用户资料（显示名、邮箱）。账号服务是事实来源：保存时先改账号服务、成功后才改本平台的镜像，
 * 所以改完用户下次登录不会被改回去。邮箱换了以后，用户用新邮箱登录。
 * 提交与错误文案由页面注入，这里只管表单。学生账号的邮箱是系统占位邮箱时照原样显示，运营可以直接换成真实邮箱。
 */
import { useEffect, useRef, useState, type FormEvent } from "react";

import type { PlatformUser, PlatformUserUpdateRequest } from "@jianti/api-client";
import { Dialog } from "@jianti/ui";

import { describeEditUserError } from "./profileErrors";

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const PLACEHOLDER_DOMAIN = "@student.invalid";

export interface EditUserDialogProps {
  /** null = 关闭。 */
  user: PlatformUser | null;
  /** 页面注入（`useUpdatePlatformUser().mutateAsync`）；失败时抛出。 */
  save: (userId: string, body: PlatformUserUpdateRequest) => Promise<unknown>;
  onSaved?: (user: PlatformUser) => void;
  onClose: () => void;
}

export function EditUserDialog({ user, save, onSaved, onClose }: EditUserDialogProps) {
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (user) {
      setDisplayName(user.displayName);
      setEmail(user.email ?? "");
      setError(null);
      setPending(false);
    }
  }, [user]);

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (!user || pending) return;
    const name = displayName.trim();
    const mail = email.trim();
    if (!name) return setError("显示名不能为空");
    if (name.length > 100) return setError("显示名最多 100 个字");
    if (mail && !EMAIL_PATTERN.test(mail)) return setError("请填写有效的邮箱，如 name@example.com");
    if (mail.toLowerCase().endsWith(PLACEHOLDER_DOMAIN) && mail.toLowerCase() !== (user.email ?? "").toLowerCase()) {
      return setError("不能使用系统占位邮箱，请填用户自己的邮箱");
    }
    // 只提交改动过的字段；邮箱框留空表示「不改」（账号服务里每个用户都必须有邮箱，不能清空）。
    const body: PlatformUserUpdateRequest = {};
    if (name !== user.displayName) body.displayName = name;
    if (mail && mail !== (user.email ?? "")) body.email = mail;
    if (Object.keys(body).length === 0) return setError("没有修改任何内容");
    setError(null);
    setPending(true);
    try {
      await save(user.id, body);
      onSaved?.(user);
      onClose();
    } catch (err) {
      setError(describeEditUserError(err));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      open={user !== null}
      onClose={() => {
        if (!pending) onClose();
      }}
      title="编辑用户"
      description={user ? `修改「${user.displayName}」的显示名和邮箱。会同步到账号服务，用户下次登录起生效。` : undefined}
      size="sm"
      dismissible={!pending}
      initialFocus={nameRef}
      className="edit-user-dialog"
      footer={
        <>
          <button type="button" className="btn" disabled={pending} onClick={onClose}>
            取消
          </button>
          <button type="submit" form="edit-user-form" className="btn btn-primary" disabled={pending} data-save-user>
            {pending ? "保存中…" : "保存"}
          </button>
        </>
      }
    >
      <form id="edit-user-form" className="edit-user-form" noValidate onSubmit={(event) => void submit(event)}>
        <label className="field">
          <span>显示名</span>
          <input
            ref={nameRef}
            className="input"
            name="displayName"
            maxLength={100}
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
          />
        </label>
        <label className="field">
          <span>邮箱</span>
          <input
            className="input"
            name="email"
            type="email"
            maxLength={254}
            autoComplete="off"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </label>
        <p className="muted edit-user-note">
          账号池和所属租户不能在这里改。{user?.email?.toLowerCase().endsWith(PLACEHOLDER_DOMAIN) ? "当前是系统占位邮箱，换成真实邮箱后用户可以用邮箱登录。" : ""}
        </p>
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
