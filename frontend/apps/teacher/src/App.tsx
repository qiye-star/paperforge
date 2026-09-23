import { JIANTI_API_CLIENT_PACKAGE_READY, RequireAuth } from "@jianti/api-client";
import { JIANTI_DOMAIN_PACKAGE_READY } from "@jianti/domain";
import { JIANTI_UI_PACKAGE_READY } from "@jianti/ui";
import "@jianti/ui/styles/globals.css";
import { createBrowserRouter, RouterProvider } from "react-router";

import { CallbackPage } from "./auth/CallbackPage";

// 骨架阶段：只验证三个共享包能被正确解析（Vite / tsc / ESLint boundaries），
// 外加 docs/rebuild/05 的登录壳接线。真实页面见 docs/rebuild/09~12。
function Home() {
  const ready = JIANTI_UI_PACKAGE_READY && JIANTI_API_CLIENT_PACKAGE_READY && JIANTI_DOMAIN_PACKAGE_READY;
  return (
    <div className="page-shell">
      <h1>拣题 · 教师端</h1>
      <p className="muted">骨架阶段（docs/rebuild/02）。共享包接线状态：{ready ? "OK" : "异常"}</p>
    </div>
  );
}

const router = createBrowserRouter([
  // 回调页必须在 <RequireAuth> 之外：这一步本身就是"还没登录"时发生的。
  { path: "/auth/callback", element: <CallbackPage /> },
  {
    path: "/*",
    element: (
      <RequireAuth app="teacher">
        <Home />
      </RequireAuth>
    ),
  },
]);

export function App() {
  return <RouterProvider router={router} />;
}
