/**
 * 教师端的角色门（与学生端 `apps/student/src/roleGate.tsx` 对称；apps 之间不能互相 import，所以各写一份）：
 * Casdoor 业务池是教师 / 学生共用的，学生账号的单点登录会话会直接登进教师端，所有教师端点都会 404（权限拒绝一律 404 是设计）。
 * 当前租户的身份是 `student` 时，壳里不渲染任何业务页面（也就不发这些注定 404 的请求），只说明原因、给出路。
 * **只拦 `student`**：`school_admin` 现在就能用教师端的部分页面，照常放行；会话还没带租户（`null`）也不拦，交给页面自己的加载态。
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

/** 教师端要不要把这个身份挡在门外：只挡学生。 */
export function isBlockedFromTeacher(role: string | null): boolean {
  return role === "student";
}

export function NotTeacherNotice({ role, userName, onLogout }: { role: string; userName: string; onLogout: () => void }) {
  const roleLabel = ROLE_LABELS[role] ?? role;
  return (
    <div className="page-shell" data-not-teacher="">
      <EmptyState
        title="这个账号不是教师账号"
        description={`你现在登录的是「${userName || "当前账号"}」（${roleLabel}）。教师端只给老师用：退出后换教师账号登录，或者去学生端。`}
        action={
          <div className="not-teacher-actions">
            <button type="button" className="btn btn-primary" onClick={onLogout}>
              退出登录
            </button>
            <a className="btn" href="/student/">
              去学生端
            </a>
          </div>
        }
      />
    </div>
  );
}
