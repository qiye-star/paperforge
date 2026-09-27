import { useShellSession } from "@jianti/api-client";
import { AppShell, type NavItem } from "@jianti/ui";
import { Outlet } from "react-router";

// 侧栏分组与名称见 docs/rebuild/09b 第四节（设计画布「卷匠」页）；只有文字，不放图标。
const NAV_ITEMS: NavItem[] = [
  { to: "/", label: "工作台" },
  { to: "/bank", label: "题库", group: "备课" },
  { to: "/papers/new", label: "制卷", group: "备课" },
  { to: "/papers", label: "卷库", group: "备课" },
  { to: "/assignments", label: "作业批改", group: "教学", schoolOnly: true },
  { to: "/classes", label: "班级学生", group: "教学", schoolOnly: true },
  { to: "/settings/models", label: "模型配置", group: "设置" },
  { to: "/settings/usage", label: "用量与费用", group: "设置" },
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
