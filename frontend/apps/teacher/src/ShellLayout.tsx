import { useShellSession } from "@jianti/api-client";
import { AppShell, type NavItem } from "@jianti/ui";
import {
  BarChart3,
  ClipboardCheck,
  FilePlus2,
  FolderOpen,
  LibraryBig,
  House,
  SlidersHorizontal,
  Users,
} from "lucide-react";
import { Outlet } from "react-router";

// 照抄旧 components/AppShell.tsx 的 navigation 数组（含图标选择），不重新设计。
const NAV_ITEMS: NavItem[] = [
  { to: "/", label: "工作台", icon: House },
  { to: "/bank", label: "题库", icon: LibraryBig },
  { to: "/papers/new", label: "制卷", icon: FilePlus2 },
  { to: "/papers", label: "卷库", icon: FolderOpen },
  { to: "/classes", label: "班级学生", icon: Users, schoolOnly: true },
  { to: "/assignments", label: "作业批改", icon: ClipboardCheck, schoolOnly: true },
  { to: "/settings/models", label: "模型配置", icon: SlidersHorizontal },
  { to: "/settings/usage", label: "模型用量", icon: BarChart3 },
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
