/**
 * 创建租户对话框（docs/rebuild/14 §2.1）：类型、名称、初始管理员邮箱 → 建租户 + 邀请 + 在账号服务里建号。
 *
 * **一次性初始密码**：创建成功后，对话框切到结果视图，显示初始密码与登录链接（各带复制键），
 * 并明确写「仅显示一次」。密码只存在这个组件的局部 state 里——不进 query 缓存（`useCreatePlatformTenant`
 * 的 `gcTime` 为 0）、不写 localStorage；对话框关闭（含卸载）时清空。结果视图期间不允许 Esc / 点遮罩关闭，
 * 只能点「我已保存，关闭」，避免误触后密码再也找不回来。
 */
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Copy } from "lucide-react";

import type { PlatformTenantCreated, PlatformTenantCreateRequest } from "@jianti/api-client";
import { Dialog, SegmentedControl } from "@jianti/ui";

import { describeTenantError } from "./errorMessages";
import { kindLabel, loginLink } from "./tenantsModel";

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const KIND_OPTIONS = [
  { value: "school" as const, label: "学校" },
  { value: "personal" as const, label: "个人" },
];

export interface CreateTenantDialogProps {
  open: boolean;
  onClose: () => void;
  /** 页面注入（`useCreatePlatformTenant().mutateAsync`）；拒绝时用 `describeTenantError` 转文案。 */
  create: (body: PlatformTenantCreateRequest) => Promise<PlatformTenantCreated>;
  /** 测试注入站点 origin；缺省取当前页。 */
  origin?: string;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function CopyRow({ label, value, secret = false }: { label: string; value: string; secret?: boolean }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  return (
    <div className="tenant-secret-row">
      <span className="tenant-secret-label">{label}</span>
      <code className={secret ? "tenant-secret-value is-secret" : "tenant-secret-value"} data-secret={secret ? "" : undefined}>
        {value}
      </code>
      <button
        type="button"
        className="btn btn-small"
        aria-label={`复制${label}`}
        onClick={async () => setState((await copyText(value)) ? "done" : "failed")}
      >
        <Copy size={13} aria-hidden="true" /> {state === "done" ? "已复制" : state === "failed" ? "复制失败，请手动选中" : "复制"}
      </button>
    </div>
  );
}

export function CreateTenantDialog({ open, onClose, create, origin }: CreateTenantDialogProps) {
  const [kind, setKind] = useState<"school" | "personal">("school");
  const [name, setName] = useState("");
  const [adminEmail, setAdminEmail] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<PlatformTenantCreated | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  // 每次打开都从空白开始；关闭（open 变 false）与卸载都清掉结果——初始密码不留在内存里。
  useEffect(() => {
    if (open) {
      setKind("school");
      setName("");
      setAdminEmail("");
      setPending(false);
      setError(null);
      setResult(null);
    } else {
      setResult(null);
    }
    return () => setResult(null);
  }, [open]);

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (pending) return;
    const trimmedName = name.trim();
    const email = adminEmail.trim();
    if (!trimmedName) return setError("请填写租户名称");
    if (trimmedName.length > 100) return setError("租户名称最多 100 个字");
    if (!EMAIL_PATTERN.test(email)) return setError("请填写有效的管理员邮箱");
    setError(null);
    setPending(true);
    try {
      setResult(await create({ kind, name: trimmedName, adminEmail: email }));
    } catch (err) {
      setError(describeTenantError(err));
    } finally {
      setPending(false);
    }
  }

  const siteOrigin = origin ?? (typeof window === "undefined" ? "" : window.location.origin);

  if (result) {
    const link = loginLink(result.tenant.kind, siteOrigin);
    return (
      <Dialog
        open={open}
        onClose={onClose}
        title="租户已创建"
        size="md"
        dismissible={false}
        hideClose
        className="tenant-dialog"
        footer={
          <button type="button" className="btn btn-primary" data-created-close onClick={onClose}>
            我已保存，关闭
          </button>
        }
      >
        <p className="tenant-created-lead">
          已创建{kindLabel(result.tenant.kind)}「{result.tenant.name}」，并向 {result.invitation.email} 发出管理员邀请。
        </p>
        <div className="tenant-once-note" role="note">
          初始密码仅显示一次，关闭后无法再次查看。请现在复制并通过安全渠道交给管理员；他首次登录后应立即修改密码。
        </div>
        {result.initialPassword ? (
          <CopyRow label="初始密码" value={result.initialPassword} secret />
        ) : (
          <p className="muted">没有生成初始密码：该邮箱的账号可能已存在，请让对方使用原密码登录。</p>
        )}
        <CopyRow label="登录链接" value={link} />
      </Dialog>
    );
  }

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!pending) onClose();
      }}
      title="创建租户"
      description="创建后会为初始管理员在账号服务里建号，并一次性给出初始密码。"
      size="sm"
      dismissible={!pending}
      initialFocus={nameRef}
      className="tenant-dialog"
      footer={
        <>
          <button type="button" className="btn" disabled={pending} onClick={onClose}>
            取消
          </button>
          <button type="submit" form="create-tenant-form" className="btn btn-primary" disabled={pending}>
            {pending ? "创建中…" : "创建"}
          </button>
        </>
      }
    >
      <form id="create-tenant-form" className="tenant-form" noValidate onSubmit={(event) => void submit(event)}>
        <div className="field">
          <span id="tenant-kind-label">类型</span>
          <SegmentedControl
            id="create-tenant-kind"
            ariaLabel="租户类型"
            role="radiogroup"
            value={kind}
            onChange={setKind}
            options={KIND_OPTIONS}
          />
        </div>
        <label className="field">
          <span>租户名称</span>
          <input
            ref={nameRef}
            className="input"
            name="name"
            value={name}
            maxLength={100}
            placeholder={kind === "school" ? "例如：实验中学" : "例如：李老师工作室"}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label className="field">
          <span>初始管理员邮箱</span>
          <input
            className="input"
            name="adminEmail"
            type="email"
            value={adminEmail}
            maxLength={254}
            placeholder="admin@school.example"
            onChange={(event) => setAdminEmail(event.target.value)}
          />
        </label>
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
