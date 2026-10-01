import { useShellSession } from "@jianti/api-client";
import { AppShell, type NavItem } from "@jianti/ui";
import { Archive, ChartColumn, ClipboardCheck, FilePen, LayoutDashboard, Library, SlidersHorizontal, Users } from "lucide-react";
import { Outlet } from "react-router";

import { activeRole, isBlockedFromTeacher, NotTeacherNotice } from "./roleGate";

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
  const role = activeRole(session.tenants, session.activeTenantId);
  const blocked = isBlockedFromTeacher(role);

  return (
    <AppShell
      navItems={NAV_ITEMS}
      teacherContext={!blocked}
      teacherMode={session.teacherMode}
      accountMenu={{
        userName: session.user?.displayName ?? "",
        email: session.user?.email ?? null,
        tenants: session.tenants,
        activeTenantId: session.activeTenantId,
        onSwitchTenant: session.onSwitchTenant,
        onLogout: session.onLogout,
        onChangePassword: session.onChangePassword,
        teacherMode: session.teacherMode,
      }}
    >
      {blocked ? (
        // 学生账号：不渲染任何教师页（它们的请求对学生必然 404），只说明原因、给出路。
        <NotTeacherNotice role={role ?? ""} userName={session.user?.displayName ?? ""} onLogout={session.onLogout} />
      ) : (
        <Outlet />
      )}
    </AppShell>
  );
}
