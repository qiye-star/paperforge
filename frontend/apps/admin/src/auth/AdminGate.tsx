/**
 * admin 端根路由守卫，**不是** `<RequireAuth>`——那个组件无条件自动把用户跳去 Casdoor，
 * 且只认识单一 `app`。admin 有两个认证池，未登录时用户需要先选身份（`<LoginChoice>`），
 * 不能替他自动决定跳哪个池子。
 *
 * 用 `useLocation()` 拿 `returnTo`（路由相对路径，天然不带 `/admin` basename 前缀），
 * 不用 `window.location`——那样拿到的是带 basename 的完整浏览器路径，经
 * `startLogin` → `handleAuthCallback` 原样传回来，`navigate()` 收到带 basename 的路径会把
 * basename 拼两遍（见 `../auth/CallbackPage.tsx` 的说明）。
 */
import { getSession, subscribeSession, type SessionState } from "@jianti/api-client";
import { useEffect, useState, type ReactNode } from "react";
import { Navigate, useLocation } from "react-router";

export function AdminGate({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<SessionState | null>(() => getSession());
  const location = useLocation();

  useEffect(() => subscribeSession(setSession), []);

  if (!session) {
    const returnTo = `${location.pathname}${location.search}${location.hash}`;
    return <Navigate to="/login" replace state={{ returnTo }} />;
  }

  return children;
}
