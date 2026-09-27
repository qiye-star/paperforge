import { useShellSession } from "@jianti/api-client";
import { AppShell, type NavItem } from "@jianti/ui";
import { Outlet } from "react-router";

// 用 apps/admin/CLAUDE.md 里的 features/ 目录名占位（docs/rebuild/09 范围决策 7），
// 真实页面留给 docs/rebuild/14。health 仅运营可见，其余两类使用者共用。
const NAV_ITEMS: NavItem[] = [
  // 分组见 docs/rebuild/09b 第四节（按 docs/rebuild/14 的两类使用者）；只有文字，不放图标。
  { to: "/users", label: "用户管理", group: "学校管理" },
  { to: "/classes", label: "班级学生", group: "学校管理" },
  { to: "/bank", label: "题库管理", group: "学校管理" },
  { to: "/reports", label: "作业报表", group: "学校管理" },
  { to: "/", label: "租户管理", group: "平台运营" },
  { to: "/models", label: "模型池", group: "平台运营" },
  { to: "/quotas", label: "配额设置", group: "平台运营" },
  { to: "/billing", label: "用量账单", group: "平台运营" },
  { to: "/health", label: "系统健康", group: "平台运营" },
];

export function ShellLayout() {
  const session = useShellSession();

  return (
    <AppShell
      navItems={NAV_ITEMS}
      teacherContext={false}
      teacherMode={session.teacherMode}
      accountMenu={{
        userName: session.user?.displayName ?? "",
        email: session.user?.email ?? null,
        tenants: session.tenants,
        activeTenantId: session.activeTenantId,
        onSwitchTenant: session.onSwitchTenant,
        onLogout: session.onLogout,
        teacherMode: session.teacherMode,
      }}
    >
      <Outlet />
    </AppShell>
  );
}
