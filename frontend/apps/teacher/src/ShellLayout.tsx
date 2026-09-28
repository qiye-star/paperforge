import { useShellSession } from "@jianti/api-client";
import { AppShell, type NavItem } from "@jianti/ui";
import { Archive, ChartColumn, ClipboardCheck, FilePen, LayoutDashboard, Library, SlidersHorizontal, Users } from "lucide-react";
import { Outlet } from "react-router";

// 09c §5.2：图标见规格表
const NAV_ITEMS: NavItem[] = [
  { to: "/", label: "工作台", icon: LayoutDashboard },
  { to: "/bank", label: "题库", group: "备课", icon: Library },
  { to: "/papers/new", label: "制卷", group: "备课", icon: FilePen },
  { to: "/papers", label: "卷库", group: "备课", icon: Archive },
  { to: "/assignments", label: "作业批改", group: "教学", icon: ClipboardCheck, schoolOnly: true },
  { to: "/classes", label: "班级学生", group: "教学", icon: Users, schoolOnly: true },
  { to: "/settings/models", label: "模型配置", group: "设置", icon: SlidersHorizontal },
  { to: "/settings/usage", label: "用量与费用", group: "设置", icon: ChartColumn },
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
