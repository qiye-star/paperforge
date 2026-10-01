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
import { useQueryClient, type QueryClient } from "@tanstack/react-query";

import { getSession, getSessionApp, logout, setActiveTenantId, subscribeSession, type SessionState } from "../auth";
import { describeChangePasswordError, useChangePassword, type ChangePasswordInput } from "./changePassword";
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
  /** 修改自己的密码；失败时抛 `Error`，`message` 是可直接展示给用户的中文原因。 */
  onChangePassword: (input: ChangePasswordInput) => Promise<void>;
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

/**
 * 切换教学租户后要重置的缓存（final-review-C M6，残留轮修正）——`qk.*` 没有一个 key 带租户 id，
 * `queryClient` 因此整体属于切换前的那个租户：不重置的话，切换后旧租户的题库/文件夹/统计会
 * 一直挂在屏幕上直到某个别的事件恰好触发重新请求，写操作按 id 命中也可能悄悄改到另一个租户的数据
 * （`TeacherProfileDialog` 就是这样，会用旧租户的 `profile` 打开、把值存进新租户）。
 *
 * **用 `queryClient.resetQueries()`，不是 `clear()`**：`clear()` 只是把 query 从缓存里摘掉，
 * 不通知任何观察者——挂载中的 `useQuery`（比如常驻的 `BankPage`）不会重新渲染，也不会自己重新
 * 发请求，旧租户的卡片/文件夹/统计原样留在屏幕上，直到用户手动重试或触发别的失效才会消失（这是
 * 残留轮发现的回归：比修之前的"不管"还更接近正确，但仍然不够）。`resetQueries()` 把每条匹配的
 * query 重置回初始状态（`data` 变回 `undefined`，通知所有观察者）并对**活跃**（有挂载观察者）的
 * query 立即重新发起请求；不匹配任何 filter 时默认作用于全部 query，语义上等价于"清空并重新
 * 拉取"，但会经过正常的通知链路。
 *
 * 不按 `removeQueries` 挑着留：`getSession()`/`subscribeSession()` 的会话状态（当前用户、租户
 * 列表、`activeTenantId`）走的是 `auth/session.ts` 里一个独立的、不经过 TanStack Query 的模块级
 * 订阅（见该文件顶部注释），并不在这份 `queryClient` 缓存里，所以没有 "session/me" 这条 query
 * 需要在重置时特意排除。
 */
export function resetSessionQueryCache(queryClient: QueryClient): void {
  void queryClient.resetQueries();
}

export interface UseShellSessionOptions {
  /** 默认 true。运营会话（无租户）传 false：跳过 `/tenant/settings`，teacherMode 取默认值。 */
  tenantSettings?: boolean;
}

export function useShellSession(options: UseShellSessionOptions = {}): ShellSessionResult {
  const [session, setSessionState] = useState<SessionState | null>(() => getSession());
  useEffect(() => subscribeSession(setSessionState), []);
  const { teacherMode, isLoading: teacherModeLoading } = useTeacherMode({ enabled: options.tenantSettings ?? true });
  const queryClient = useQueryClient();
  const { mutateAsync: changePassword } = useChangePassword();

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
    resetSessionQueryCache(queryClient);
  }, [queryClient]);

  const onLogout = useCallback(() => {
    const app = getSessionApp();
    if (!app) return;
    void logout(app, "/");
  }, []);

  const onChangePassword = useCallback(
    async (input: ChangePasswordInput) => {
      try {
        await changePassword(input);
      } catch (err) {
        throw new Error(describeChangePasswordError(err));
      }
    },
    [changePassword],
  );

  return {
    user: session?.user ?? null,
    tenants,
    activeTenantId: session?.activeTenantId ?? null,
    onSwitchTenant,
    onLogout,
    onChangePassword,
    teacherMode,
    teacherModeLoading,
  };
}
