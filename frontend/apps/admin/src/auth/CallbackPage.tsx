/**
 * `/auth/callback`：管理后台的 OIDC 回调页。跟教师端/学生端的关键区别——admin 有两个认证池
 * （`admin`/`admin-ops`），两个 `<LoginChoice>` 按钮都落在同一个 `/admin/auth/callback` 路由上
 * （`jianti_adapters/auth/apps.py::get_app`："admin 与 admin-ops 共用同一个回调页"），这个页面
 * 自己不知道这次完成的是哪个池子的登录，得用 `peekPendingAuthApp` 按 URL 的 `state` 参数反查。
 *
 * `returnTo` 走的是 `AdminGate` → `LoginChoice` 那条路，本来就是路由相对路径（不带 `/admin`
 * 前缀），不需要再剥 basename——跟 student 那个回调页不一样，见那边的注释对比。
 */
import { AuthCallbackError, handleAuthCallback, LOGOUT_STATE, peekPendingAuthApp } from "@jianti/api-client";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";

const CALLBACK_PATH = "/admin/auth/callback";
const CANDIDATE_APPS = ["admin", "admin-ops"] as const;

export function CallbackPage() {
  const [error, setError] = useState<string | null>(null);
  const navigate = useNavigate();

  useEffect(() => {
    let cancelled = false;
    const url = new URL(window.location.href);
    const state = url.searchParams.get("state");

    // Casdoor 登出后带着 state=LOGOUT_STATE、没有 code 回到这里（两个池共用同一个回调页，登出时没有
    // 「待处理的登录」可反查，见下）。这不是登录失败，直接回登录页；本地会话在 logout() 里已经清掉了。
    if (!url.searchParams.get("code") && state === LOGOUT_STATE) {
      navigate("/login", { replace: true });
      return;
    }

    const resolvedApp = state ? peekPendingAuthApp(CANDIDATE_APPS, state) : null;

    if (!resolvedApp) {
      setError("登录状态已过期或这个回调已经处理过，请重新登录");
      return;
    }

    void handleAuthCallback(resolvedApp, CALLBACK_PATH, url)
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
        <a href="/admin/login">返回登录页重试</a>
      </div>
    );
  }

  return (
    <div className="page-shell">
      <p className="muted">正在完成登录…</p>
    </div>
  );
}
