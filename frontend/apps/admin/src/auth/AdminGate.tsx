/**
 * admin 端根路由守卫，**不是** `<RequireAuth>`——那个组件无条件自动把用户跳去 Casdoor，
 * 且只认识单一 `app`。admin 有两个认证池，未登录时用户需要先选身份（`<LoginChoice>`），
 * 不能替他自动决定跳哪个池子。
 *
 * 用 `useLocation()` 拿 `returnTo`（路由相对路径，天然不带 `/admin` basename 前缀），
 * 不用 `window.location`——那样拿到的是带 basename 的完整浏览器路径，经
 * `startLogin` → `handleAuthCallback` 原样传回来，`navigate()` 收到带 basename 的路径会把
 * basename 拼两遍（见 `../auth/CallbackPage.tsx` 的说明）。
 *
 * **整页刷新恢复会话**：内存里没有 token 时，先依次用 httpOnly 刷新 cookie 静默恢复两个池子
 * （`restoreSession("admin")` → `restoreSession("admin-ops")`，与 `<RequireAuth>` 同一机制），
 * 都恢复不了才去 `/login`。恢复期间不渲染任何内容，避免 F5 时闪到登录页。
 */
import { getSession, restoreSession, subscribeSession, type SessionState } from "@jianti/api-client";
import { useEffect, useState, type ReactNode } from "react";
import { Navigate, useLocation } from "react-router";

export function AdminGate({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<SessionState | null>(() => getSession());
  const [restoring, setRestoring] = useState(() => getSession() === null);
  const location = useLocation();

  useEffect(() => subscribeSession(setSession), []);

  useEffect(() => {
    if (getSession()) {
      setRestoring(false);
      return;
    }
    let cancelled = false;
    void (async () => {
      const restored = (await restoreSession("admin")) || (await restoreSession("admin-ops"));
      void restored; // 成功时 setSession 已通知订阅者；无论成败，恢复流程到此结束
      if (!cancelled) setRestoring(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (!session) {
    if (restoring) return null;
    const returnTo = `${location.pathname}${location.search}${location.hash}`;
    return <Navigate to="/login" replace state={{ returnTo }} />;
  }

  return children;
}
