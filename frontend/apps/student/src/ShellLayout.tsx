import { useShellSession } from "@jianti/api-client";
import { AppShell, type NavItem } from "@jianti/ui";
import { BookMarked, ClipboardList, FileCheck2, PenLine, Target } from "lucide-react";
import { Outlet } from "react-router";

// 旧系统没有学生端，没有导航可搬——用 apps/student/CLAUDE.md 里的 features/ 目录名占位
// （docs/rebuild/09 范围决策 7），真实页面留给 docs/rebuild/13。图标见 09c §5.2。
const NAV_ITEMS: NavItem[] = [
  { to: "/", label: "作业", icon: ClipboardList },
  { to: "/answering", label: "作答", icon: PenLine },
  { to: "/results", label: "批改结果", icon: FileCheck2 },
  { to: "/mistakes", label: "错题本", icon: BookMarked },
  { to: "/practice", label: "自主练习", icon: Target },
];

export function ShellLayout() {
  const session = useShellSession();

  return (
    <AppShell
      navItems={NAV_ITEMS}
      teacherContext={false}
      hue="sky"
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
