import { JIANTI_API_CLIENT_PACKAGE_READY, RequireAuth } from "@jianti/api-client";
import { JIANTI_DOMAIN_PACKAGE_READY } from "@jianti/domain";
import { JIANTI_UI_PACKAGE_READY, PlaceholderPage } from "@jianti/ui";
import "@jianti/ui/styles/globals.css";
import { createBrowserRouter, RouterProvider } from "react-router";

import { CallbackPage } from "./auth/CallbackPage";
import { ShellLayout } from "./ShellLayout";

function Home() {
  const ready = JIANTI_UI_PACKAGE_READY && JIANTI_API_CLIENT_PACKAGE_READY && JIANTI_DOMAIN_PACKAGE_READY;
  return (
    <div className="page-shell">
      <h1>拣题 · 学生端</h1>
      <p className="muted">骨架阶段（docs/rebuild/09）。共享包接线状态：{ready ? "OK" : "异常"}</p>
    </div>
  );
}

const router = createBrowserRouter(
  [
    { path: "auth/callback", element: <CallbackPage /> },
    {
      element: (
        <RequireAuth app="student">
          <ShellLayout />
        </RequireAuth>
      ),
      children: [
        { index: true, element: <Home /> },
        { path: "answering", element: <PlaceholderPage title="作答" /> },
        { path: "results", element: <PlaceholderPage title="批改结果" /> },
        { path: "mistakes", element: <PlaceholderPage title="错题本" /> },
        { path: "practice", element: <PlaceholderPage title="自主练习" /> },
      ],
    },
  ],
  // vite.config.ts 的 base:"/student/" 只管产物资源前缀；路由 basename 要单独告诉
  // react-router，否则 useLocation()/<Link> 算出来的路径不带 /student 前缀，
  // 跟 nginx 的 try_files 回退路径对不上。
  { basename: "/student" },
);

export function App() {
  return <RouterProvider router={router} />;
}
