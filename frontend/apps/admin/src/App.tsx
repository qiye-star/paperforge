import { JIANTI_API_CLIENT_PACKAGE_READY } from "@jianti/api-client";
import { JIANTI_DOMAIN_PACKAGE_READY } from "@jianti/domain";
import { JIANTI_UI_PACKAGE_READY, PlaceholderPage } from "@jianti/ui";
import "@jianti/ui/styles/globals.css";
import { createBrowserRouter, RouterProvider } from "react-router";

import { AdminGate } from "./auth/AdminGate";
import { CallbackPage } from "./auth/CallbackPage";
import { LoginChoice } from "./auth/LoginChoice";
import { ShellLayout } from "./ShellLayout";

function Home() {
  const ready = JIANTI_UI_PACKAGE_READY && JIANTI_API_CLIENT_PACKAGE_READY && JIANTI_DOMAIN_PACKAGE_READY;
  return (
    <div className="page-shell">
      <h1>卷匠 · 管理后台</h1>
      <p className="muted">骨架阶段（docs/rebuild/09）。共享包接线状态：{ready ? "OK" : "异常"}</p>
    </div>
  );
}

const router = createBrowserRouter(
  [
    // /auth/callback 和 /login 都在 AdminGate 之外——它们本身就是"还没登录"时要走到的页面。
    { path: "auth/callback", element: <CallbackPage /> },
    { path: "login", element: <LoginChoice /> },
    {
      element: (
        <AdminGate>
          <ShellLayout />
        </AdminGate>
      ),
      children: [
        { index: true, element: <Home /> },
        { path: "users", element: <PlaceholderPage title="用户管理" /> },
        { path: "classes", element: <PlaceholderPage title="班级学生" /> },
        { path: "bank", element: <PlaceholderPage title="题库管理" /> },
        { path: "models", element: <PlaceholderPage title="模型池" /> },
        { path: "quotas", element: <PlaceholderPage title="配额设置" /> },
        { path: "billing", element: <PlaceholderPage title="用量账单" /> },
        { path: "reports", element: <PlaceholderPage title="作业报表" /> },
        { path: "health", element: <PlaceholderPage title="系统健康" /> },
      ],
    },
  ],
  { basename: "/admin" },
);

export function App() {
  return <RouterProvider router={router} />;
}
