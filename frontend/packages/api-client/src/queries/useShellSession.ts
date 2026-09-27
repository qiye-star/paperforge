/**
 * AppShell/账号菜单需要的数据接线，三个 app 写一次、共用（docs/rebuild/09 第五节，
 * `@jianti/ui` 的 `<AppShell>`/`<AccountMenu>` 硬性不取数，数据必须由 app 层注入——见
 * `packages/ui/CLAUDE.md`"不取数"硬规则）。
 *
 * **不接受 `app` 参数**——`onLogout` 需要知道当前会话是从哪个认证池登录的（admin 有
 * `admin`/`admin-ops` 两个池），靠 `getSessionApp()`（`session.ts` 里已经在追踪的
 * `currentApp`）取，不需要调用方在每个 app 里重复传一遍。
 */
import { useCallback, useEffect, useMemo, useState } from "react";

import { getSession, getSessionApp, logout, setActiveTenantId, subscribeSession, type SessionState } from "../auth";
import { useTeacherMode } from "./tenantSettings";

export interface ShellSessionTenant {
  id: string;
  name: string;
  role: string;
}

export interface ShellSessionResult {
  user: SessionState["user"] | null;
  tenants: ShellSessionTenant[];
  activeTenantId: string | null;
  onSwitchTenant: (tenantId: string) => void;
  onLogout: () => void;
  teacherMode: ReturnType<typeof useTeacherMode>["teacherMode"];
  teacherModeLoading: boolean;
}

/** 当前活跃租户里的角色（`teacher` / `school_admin` / `student`）；没有活跃租户时为 null。 */
export function resolveActiveRole(
  tenants: readonly ShellSessionTenant[],
  activeTenantId: string | null,
): string | null {
  return tenants.find((tenant) => tenant.id === activeTenantId)?.role ?? null;
}

/**
 * 只是**界面**上按角色显示/隐藏（如「设为全校默认」只给学校管理员看）——权限的权威判断永远在服务端，
 * 页面拿到 403/404 仍按错误码处理。
 */
export function useActiveTenantRole(): string | null {
  const [session, setSessionState] = useState<SessionState | null>(() => getSession());
  useEffect(() => subscribeSession(setSessionState), []);
  return useMemo(() => {
    const membership = session?.tenants.find((tenant) => tenant.tenantId === session.activeTenantId);
    return membership?.role ?? null;
  }, [session]);
}

export function useShellSession(): ShellSessionResult {
  const [session, setSessionState] = useState<SessionState | null>(() => getSession());
  useEffect(() => subscribeSession(setSessionState), []);
  const { teacherMode, isLoading: teacherModeLoading } = useTeacherMode();

  const tenants = useMemo<ShellSessionTenant[]>(
    () => (session?.tenants ?? []).map((membership) => ({
      id: membership.tenantId,
      name: membership.tenantName,
      role: membership.role,
    })),
    [session],
  );

  const onSwitchTenant = useCallback((tenantId: string) => {
    setActiveTenantId(tenantId);
  }, []);

  const onLogout = useCallback(() => {
    const app = getSessionApp();
    if (!app) return;
    void logout(app, "/");
  }, []);

  return {
    user: session?.user ?? null,
    tenants,
    activeTenantId: session?.activeTenantId ?? null,
    onSwitchTenant,
    onLogout,
    teacherMode,
    teacherModeLoading,
  };
}
