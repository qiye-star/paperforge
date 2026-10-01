import { ChevronDown, KeyRound, LogOut } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ChangePasswordDialog, type ChangePasswordDialogProps } from "./PasswordDialog";
import { TEACHER_MODE_LABEL } from "./teacherMode";

/**
 * 账号菜单——旧系统完全没有账号体系（`ownerId` 硬编码 `"local-demo"`），这是纯新增 UI
 * （docs/rebuild/09 第五节）。09b 起放在顶栏右侧（docs/rebuild/09b 第四节），内容不变。
 * 纯展示：不 import `@jianti/api-client`，数据/回调全部由 app 层的 `useShellSession()` 注入
 * （`packages/ui/CLAUDE.md`"不取数"硬规则）。
 *
 * `tenants`/`activeTenantId` 用 ui 自己的字段名（`id`/`name`），不是 `MembershipOut` 的
 * `tenantId`/`tenantName`——那会要求这里 import api-client 的类型，违反上面那条硬规则。
 */
export interface AccountMenuTenant {
  id: string;
  name: string;
  role: string;
}

export interface AccountMenuProps {
  userName: string;
  email: string | null;
  tenants: AccountMenuTenant[];
  activeTenantId: string | null;
  onSwitchTenant: (tenantId: string) => void;
  onLogout: () => void;
  /** 修改自己的密码（需当前密码）。不传则菜单里不出现「修改密码」。失败时抛 `Error`，`message` 直接展示。 */
  onChangePassword?: ChangePasswordDialogProps["onSubmit"];
  /** 个人/学校模式，只读展示（契约里目前没有切换端点，见 docs/rebuild/09 范围决策 3）。 */
  teacherMode: string;
}

export function AccountMenu({
  userName, email, tenants, activeTenantId, onSwitchTenant, onLogout, onChangePassword, teacherMode,
}: AccountMenuProps) {
  const [open, setOpen] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const activeTenant = tenants.find((tenant) => tenant.id === activeTenantId);

  useEffect(() => {
    if (!open) return;
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  return (
    <div ref={rootRef} className={`account-menu${open ? " open" : ""}`}>
      <button type="button" className="account-trigger" aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen((value) => !value)}>
        <span className="account-avatar" aria-hidden="true">{userName.slice(0, 1).toUpperCase()}</span>
        <span className="account-trigger-text">
          <strong>{userName}</strong>
          <small>{activeTenant?.name ?? "未加入任何空间"}</small>
        </span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div className="account-panel">
          <div className="account-panel-section">
            <span>我的账号</span>
            <div>
              <strong className="account-name">{userName}</strong>
              {email && <small className="account-email">{email}</small>}
              {TEACHER_MODE_LABEL[teacherMode] && <small className="account-email">{TEACHER_MODE_LABEL[teacherMode]}</small>}
            </div>
          </div>
          {tenants.length > 1 && (
            <div className="account-panel-section">
              <span>切换工作空间（{activeTenant?.role ?? ""}）</span>
              <div className="account-tenant-list">
                {tenants.map((tenant) => (
                  <button
                    type="button"
                    key={tenant.id}
                    aria-current={tenant.id === activeTenantId}
                    onClick={() => {
                      onSwitchTenant(tenant.id);
                      setOpen(false);
                    }}
                  >
                    <span>{tenant.name}</span>
                    <span className="tag">{tenant.role}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {onChangePassword ? (
            <button
              type="button"
              className="account-logout account-change-password"
              onClick={() => {
                setOpen(false);
                setPasswordOpen(true);
              }}
            >
              <KeyRound size={15} aria-hidden="true" />
              修改密码
            </button>
          ) : null}
          <button type="button" className="account-logout" onClick={onLogout}>
            <LogOut size={15} aria-hidden="true" />
            退出登录
          </button>
        </div>
      )}
      {onChangePassword ? (
        <ChangePasswordDialog open={passwordOpen} onClose={() => setPasswordOpen(false)} onSubmit={onChangePassword} />
      ) : null}
    </div>
  );
}
