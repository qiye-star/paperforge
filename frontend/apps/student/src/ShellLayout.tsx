import { useShellSession } from "@jianti/api-client";
import { AppShell, type NavItem } from "@jianti/ui";
import { Outlet } from "react-router";

// 旧系统没有学生端，没有导航可搬——用 apps/student/CLAUDE.md 里的 features/ 目录名占位
// （docs/rebuild/09 范围决策 7），真实页面留给 docs/rebuild/13。
const NAV_ITEMS: NavItem[] = [
  // 只有文字，不放图标（docs/rebuild/09b 第四节）。
  { to: "/", label: "作业" },
  { to: "/answering", label: "作答" },
  { to: "/results", label: "批改结果" },
  { to: "/mistakes", label: "错题本" },
  { to: "/practice", label: "自主练习" },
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
