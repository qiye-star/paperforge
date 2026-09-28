/**
 * 学生端的角色门：Casdoor 业务池是教师 / 学生共用的，教师账号的单点登录会话会直接登进学生端
 * （13 阶段真实栈验收撞到：页面只剩「作业列表没加载出来」，所有 /student/* 请求 404——权限拒绝一律 404 是设计）。
 * 当前租户的身份不是学生时，壳里不渲染任何学生页（也就不发这些注定 404 的请求），只说明原因、给出路。
 */
import type { ShellSessionTenant } from "@jianti/api-client";
import { EmptyState } from "@jianti/ui";

const ROLE_LABELS: Readonly<Record<string, string>> = {
  teacher: "教师",
  school_admin: "学校管理员",
  student: "学生",
};

/** 当前生效租户里的身份；会话还没带租户时返回 null（交给页面自己的加载态）。 */
export function activeRole(tenants: readonly ShellSessionTenant[], activeTenantId: string | null): string | null {
  const active = tenants.find((tenant) => tenant.id === activeTenantId) ?? tenants[0];
  return active ? active.role : null;
}

export function isNonStudentRole(role: string | null): boolean {
  return role !== null && role !== "student";
}

export function NotStudentNotice({ role, userName, onLogout }: { role: string; userName: string; onLogout: () => void }) {
  const roleLabel = ROLE_LABELS[role] ?? role;
  return (
    <div className="page-shell" data-not-student="">
      <EmptyState
        title="这个账号不是学生账号"
        description={`你现在登录的是「${userName || "当前账号"}」（${roleLabel}）。学生端只给学生用：退出后换学生账号登录，或者回到教师端。`}
        action={
          <div className="not-student-actions">
            <button type="button" className="btn btn-act" onClick={onLogout}>
              退出登录
            </button>
            <a className="btn" href="/">
              去教师端
            </a>
          </div>
        }
      />
    </div>
  );
}
