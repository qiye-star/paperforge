import { useShellSession } from "@jianti/api-client";
import { AppShell } from "@jianti/ui";
import { Outlet } from "react-router";

import { audienceForPool, navItemsFor } from "./nav";
import { activeRole, hasNoSpace, isBlockedFromAdmin, NoSpaceNotice, NotAdminNotice } from "./roleGate";

// 菜单按使用者类型出两套（nav.ts，docs/rebuild/14 §一 矩阵）。运营会话没有租户，
// 不请求 /tenant/settings（tenantSettings: false），账号菜单在 tenants 为空时显示「未加入任何空间」。
// teacherMode 传空串：管理后台不展示教学模式，AccountMenu 也就不渲染那一行。
export function ShellLayout() {
  const session = useShellSession({ tenantSettings: false });
  const audience = audienceForPool(session.user?.pool);
  // 业务池里的教师 / 学生账号：不渲染任何管理页面（也不发注定 404 的请求），只说明原因。
  const role = audience === "school" ? activeRole(session.tenants, session.activeTenantId) : null;
  const blocked = isBlockedFromAdmin(role);
  // 业务池里一个学校都没有的账号：校管菜单每一页都会 404，不给菜单，只说明原因（运营池本来就没有租户，不看）。
  const noSpace = audience === "school" && hasNoSpace(session.user, session.tenants);

  return (
    <AppShell
      navItems={blocked || noSpace ? [] : navItemsFor(audience)}
      teacherContext={false}
      hue="slate"
      teacherMode=""
      accountMenu={{
        userName: session.user?.displayName ?? "",
        email: session.user?.email ?? null,
        tenants: session.tenants,
        activeTenantId: session.activeTenantId,
        onSwitchTenant: session.onSwitchTenant,
        onLogout: session.onLogout,
        onChangePassword: session.onChangePassword,
        teacherMode: "",
      }}
    >
      {noSpace ? (
        <NoSpaceNotice userName={session.user?.displayName ?? ""} onLogout={session.onLogout} />
      ) : blocked && role ? (
        <NotAdminNotice role={role} userName={session.user?.displayName ?? ""} onLogout={session.onLogout} />
      ) : (
        <Outlet />
      )}
    </AppShell>
  );
}
