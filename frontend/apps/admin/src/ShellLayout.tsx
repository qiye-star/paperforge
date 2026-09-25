import { useShellSession } from "@jianti/api-client";
import { AppShell, type NavItem } from "@jianti/ui";
import { Activity, BarChart3, Building2, Gauge, GraduationCap, LibraryBig, Receipt, SlidersHorizontal, Users } from "lucide-react";
import { Outlet } from "react-router";

// 用 apps/admin/CLAUDE.md 里的 features/ 目录名占位（docs/rebuild/09 范围决策 7），
// 真实页面留给 docs/rebuild/14。health 仅运营可见，其余两类使用者共用。
const NAV_ITEMS: NavItem[] = [
  { to: "/", label: "租户管理", icon: Building2 },
  { to: "/users", label: "用户管理", icon: Users },
  { to: "/classes", label: "班级学生", icon: GraduationCap },
  { to: "/bank", label: "题库管理", icon: LibraryBig },
  { to: "/models", label: "模型池", icon: SlidersHorizontal },
  { to: "/quotas", label: "配额设置", icon: Gauge },
  { to: "/billing", label: "用量账单", icon: Receipt },
  { to: "/reports", label: "作业报表", icon: BarChart3 },
  { to: "/health", label: "系统健康", icon: Activity },
];

export function ShellLayout() {
  const session = useShellSession();

  return (
    <AppShell
      navItems={NAV_ITEMS}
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
