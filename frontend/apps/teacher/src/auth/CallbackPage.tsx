/**
 * `/auth/callback`：教师端自己的 OIDC 回调页。只做协议层收尾——校验、换 token、跳走，
 * 不渲染任何需要登录态的内容（这个路由本身在 `<RequireAuth>` 之外）。
 *
 * **必须用 `navigate()`（SPA 内部路由），不能用 `window.location.assign()`。**
 * 这是实测踩到的一个坑：access token 按 docs/rebuild/05 §3.2 的要求只存在内存里
 * （`@jianti/api-client` 的 `session.ts`，一个模块级变量），`window.location.assign()`
 * 会触发整页刷新，把这个模块连同它持有的 token 一起清空——`handleAuthCallback()`
 * 明明刚成功建立会话，落地页却因为是全新的 JS 上下文而看不到任何 session，
 * `<RequireAuth>` 于是判定"未登录"又跳回 Casdoor，表现为登录成功后又回到登录页，
 * 在浏览器里手点一遍完全复现。
 */

import { AuthCallbackError, handleAuthCallback } from "@jianti/api-client";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";

const APP = "teacher";
const CALLBACK_PATH = "/auth/callback";

export function CallbackPage() {
  const [error, setError] = useState<string | null>(null);
  const navigate = useNavigate();

  useEffect(() => {
    let cancelled = false;
    void handleAuthCallback(APP, CALLBACK_PATH, new URL(window.location.href))
      .then((returnTo) => {
        if (cancelled) return;
        navigate(returnTo, { replace: true });
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setError(cause instanceof AuthCallbackError ? cause.message : "登录失败，请重试");
      });
    return () => {
      cancelled = true;
    };
  }, [navigate]);

  if (error) {
    return (
      <div className="page-shell">
        <h1>登录失败</h1>
        <p className="muted">{error}</p>
        <a href="/">返回首页重试</a>
      </div>
    );
  }

  return (
    <div className="page-shell">
      <p className="muted">正在完成登录…</p>
    </div>
  );
}
