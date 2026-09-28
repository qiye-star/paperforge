/**
 * `<RequireAuth>`：未登录时自动跳 Casdoor，登录后回到原页面
 * （docs/rebuild/00-ROADMAP.md 09 阶段验收门的前半句，05 先把机制做出来）。
 *
 * 故意不依赖 react-router（或任何路由库）——这个包会被教师端/学生端/管理后台三个
 * 独立的 SPA 各自使用，用 `window.location` 取当前路径足够，也不用为了这一个组件
 * 让 `@jianti/api-client` 多背一个路由库的版本兼容负担。
 */

import { useEffect, useState, type ReactNode } from "react";

import { startLogin } from "./login";
import { getSession, restoreSession, subscribeSession, type SessionState } from "./session";
import type { AppKeyValue } from "./types";

export interface RequireAuthProps {
  app: AppKeyValue;
  children: ReactNode;
  /** 判定未登录、正在跳转期间展示的内容，默认什么都不渲染（避免受保护内容闪一下）。 */
  fallback?: ReactNode;
}

export function RequireAuth({ app, children, fallback = null }: RequireAuthProps): ReactNode {
  const [session, setSessionState] = useState<SessionState | null>(() => getSession());

  useEffect(() => subscribeSession(setSessionState), []);

  useEffect(() => {
    if (session) return;
    // 整页刷新后内存里没有 token：先用 httpOnly 刷新 cookie 静默恢复（`restoreSession`），
    // 恢复不了（没有 cookie / 过期 / 断网）才跳 Casdoor。恢复成功时 setSession 会通知订阅者，
    // 这里的 session 随之变成非空，不跳转。
    const returnTo = window.location.pathname + window.location.search + window.location.hash;
    let cancelled = false;
    void restoreSession(app).then((restored) => {
      if (restored || cancelled || getSession()) return;
      void startLogin(app, returnTo);
      // startLogin 内部会整页跳转（window.location.assign），组件即将随页面卸载一起消失。
    });
    return () => {
      cancelled = true;
    };
  }, [session, app]);

  if (!session) return fallback;
  return children;
}
