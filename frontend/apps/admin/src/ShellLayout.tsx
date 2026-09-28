import { useShellSession } from "@jianti/api-client";
import { AppShell, type NavItem } from "@jianti/ui";
import { Activity, Boxes, Building2, ChartColumn, Gauge, Library, Receipt, School, Users } from "lucide-react";
import { Outlet } from "react-router";

// 用 apps/admin/CLAUDE.md 里的 features/ 目录名占位（docs/rebuild/09 范围决策 7），
// 真实页面留给 docs/rebuild/14。health 仅运营可见，其余两类使用者共用。
// 分组见 docs/rebuild/09b 第四节（按 docs/rebuild/14 的两类使用者）；图标见 09c §5.2。
const NAV_ITEMS: NavItem[] = [
  { to: "/users", label: "用户管理", group: "学校管理", icon: Users },
  { to: "/classes", label: "班级学生", group: "学校管理", icon: School },
  { to: "/bank", label: "题库管理", group: "学校管理", icon: Library },
  { to: "/reports", label: "作业报表", group: "学校管理", icon: ChartColumn },
  { to: "/", label: "租户管理", group: "平台运营", icon: Building2 },
  { to: "/models", label: "模型池", group: "平台运营", icon: Boxes },
  { to: "/quotas", label: "配额设置", group: "平台运营", icon: Gauge },
  { to: "/billing", label: "用量账单", group: "平台运营", icon: Receipt },
  { to: "/health", label: "系统健康", group: "平台运营", icon: Activity },
];

export function ShellLayout() {
  const session = useShellSession();

  return (
    <AppShell
      navItems={NAV_ITEMS}
      teacherContext={false}
      hue="slate"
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
