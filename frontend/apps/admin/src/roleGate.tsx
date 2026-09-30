/**
 * 管理后台的角色门（对应教师端 / 学生端的 `roleGate.tsx`；apps 之间不能互相 import，所以各写一份）。
 * 业务池是教师 / 学生 / 学校管理员共用的：教师或学生账号的单点登录会话会直接登进管理后台，所有管理端点都会 404。
 * 业务池会话且当前租户身份是 `teacher` / `student` 时，壳里不渲染任何页面，只说明原因、给出路。
 * 运营池会话不看租户身份（没有租户）；会话还没带租户（`null`）也不拦，交给页面自己的加载态。
 */
import type { ShellSessionTenant } from "@jianti/api-client";
import { EmptyState } from "@jianti/ui";

import "./roleGate.css";

const ROLE_LABELS: Readonly<Record<string, string>> = {
  teacher: "教师",
  school_admin: "学校管理员",
  student: "学生",
};

/** 当前生效租户里的身份；会话还没带租户时返回 null。 */
export function activeRole(tenants: readonly ShellSessionTenant[], activeTenantId: string | null): string | null {
  const active = tenants.find((tenant) => tenant.id === activeTenantId) ?? tenants[0];
  return active ? active.role : null;
}

/** 管理后台要不要把这个身份挡在门外：挡教师与学生。 */
export function isBlockedFromAdmin(role: string | null): boolean {
  return role === "teacher" || role === "student";
}

/**
 * 业务池会话已登录、却一个租户（学校 / 工作空间）都没有：校管菜单下的每一页都会 404，不如直接说明。
 * 会话还没加载（没有用户）时不拦。
 */
export function hasNoSpace(user: unknown, tenants: readonly ShellSessionTenant[]): boolean {
  return user != null && tenants.length === 0;
}

export function NoSpaceNotice({ userName, onLogout }: { userName: string; onLogout: () => void }) {
  return (
    <div className="page-shell" data-no-space="">
      <EmptyState
        title="这个账号还没有加入任何学校"
        description={`你现在登录的是「${userName || "当前账号"}」。请联系学校管理员或平台运营发送邀请，接受后重新登录即可进入管理后台。`}
        action={
          <div className="not-admin-actions">
            <button type="button" className="btn btn-primary" onClick={onLogout}>
              退出登录
            </button>
          </div>
        }
      />
    </div>
  );
}

export function NotAdminNotice({ role, userName, onLogout }: { role: string; userName: string; onLogout: () => void }) {
  const roleLabel = ROLE_LABELS[role] ?? role;
  const home = role === "student" ? { href: "/student/", label: "去学生端" } : { href: "/teacher/", label: "去教师端" };
  return (
    <div className="page-shell" data-not-admin="">
      <EmptyState
        title="这个账号不是管理员账号"
        description={`你现在登录的是「${userName || "当前账号"}」（${roleLabel}）。管理后台只给学校管理员和平台运营用：退出后换管理员账号登录，或者回到你自己的入口。`}
        action={
          <div className="not-admin-actions">
            <button type="button" className="btn btn-primary" onClick={onLogout}>
              退出登录
            </button>
            <a className="btn" href={home.href}>
              {home.label}
            </a>
          </div>
        }
      />
    </div>
  );
}
