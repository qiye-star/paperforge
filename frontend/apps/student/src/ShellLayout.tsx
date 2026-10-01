import { useShellSession } from "@jianti/api-client";
import { AppShell, type NavItem } from "@jianti/ui";
import { BookMarked, ClipboardList, FileCheck2, Target } from "lucide-react";
import { Outlet } from "react-router";

import { activeRole, isNonStudentRole, NotStudentNotice } from "./roleGate";
import { StageScope } from "./stage";

// 学生端设计稿：四项导航（作答从某份作业进入，是壳外专注页，不占导航）。图标沿用 09c §5.2 学生端那一行。
// 整端一个模块色：天青（09c §5.2「学生端全部用天青」）。
const NAV_ITEMS: NavItem[] = [
  { to: "/", label: "作业", icon: ClipboardList },
  { to: "/results", label: "成绩", icon: FileCheck2 },
  { to: "/mistakes", label: "错题本", icon: BookMarked },
  { to: "/practice", label: "自主练习", icon: Target },
];

export function ShellLayout() {
  const session = useShellSession();
  const role = activeRole(session.tenants, session.activeTenantId);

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
        onChangePassword: session.onChangePassword,
        teacherMode: session.teacherMode,
      }}
    >
      {isNonStudentRole(role) ? (
        // 不进 StageScope：它会去取练习选项（学生端点），非学生账号必然 404。
        <div className="student-stage" data-stage="middle">
          <NotStudentNotice role={role ?? ""} userName={session.user?.displayName ?? ""} onLogout={session.onLogout} />
        </div>
      ) : (
        <StageScope>
          <Outlet />
        </StageScope>
      )}
    </AppShell>
  );
}
