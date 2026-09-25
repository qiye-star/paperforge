/**
 * `/auth/callback`：学生端自己的 OIDC 回调页。结构照抄 `apps/teacher/src/auth/CallbackPage.tsx`
 * （frontend/CLAUDE.md 明确要求三个 app 的接线方式完全一样），唯一实质区别是 `APP`/`CALLBACK_PATH`。
 *
 * `CALLBACK_PATH` 必须是完整浏览器路径 `"/student/auth/callback"`，不是路由相对路径
 * `"/auth/callback"`——它要跟 `window.location.origin` 拼成 `redirect_uri`，必须与后端
 * `jianti_adapters/auth/apps.py::get_app(STUDENT)` 登记的 `"/student/auth/callback"`
 * 逐字一致（`base: "/student/"` 只影响 Vite 产物的资源前缀，不会自动带进这个字符串常量）。
 *
 * 同样**必须用 `navigate()`，不能用 `window.location.assign()`**——原因见教师端同名文件的注释。
 *
 * **`returnTo` 要先剥掉 `/student` 前缀再交给 `navigate()`。** `RequireAuth`（`guard.tsx`）
 * 故意不认识 react-router 或 basename 的概念，它用裸 `window.location.pathname` 记路径，
 * 拿到的是完整浏览器路径（比如 `/student/answering`）。这个应用的路由用
 * `basename: "/student"` 注册（见 App.tsx），`navigate()` 期望收到的是**去掉 basename 之后**
 * 的路径——直接把 `/student/answering` 传给它，会被再拼一次 basename，变成
 * `/student/student/answering`，匹配不到任何路由。
 */

import { AuthCallbackError, handleAuthCallback } from "@jianti/api-client";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";

const APP = "student";
const BASENAME = "/student";
const CALLBACK_PATH = `${BASENAME}/auth/callback`;

function stripBasename(path: string): string {
  if (path === BASENAME) return "/";
  if (path.startsWith(`${BASENAME}/`)) return path.slice(BASENAME.length);
  return path;
}

export function CallbackPage() {
  const [error, setError] = useState<string | null>(null);
  const navigate = useNavigate();

  useEffect(() => {
    let cancelled = false;
    void handleAuthCallback(APP, CALLBACK_PATH, new URL(window.location.href))
      .then((returnTo) => {
        if (cancelled) return;
        navigate(stripBasename(returnTo), { replace: true });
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
        <a href="/student/">返回首页重试</a>
      </div>
    );
  }

  return (
    <div className="page-shell">
      <p className="muted">正在完成登录…</p>
    </div>
  );
}
