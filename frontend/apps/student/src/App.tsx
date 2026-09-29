import { RequireAuth } from "@jianti/api-client";
import { LoginTransition } from "@jianti/ui";
import "@jianti/ui/styles/globals.css";
import "./styles/student.css";
import { createBrowserRouter, RouterProvider } from "react-router";

import { CallbackPage } from "./auth/CallbackPage";
import { ShellLayout } from "./ShellLayout";

// docs/rebuild/13 Task 17/18 + 学生端设计稿（设计画布「卷匠 · 学生端」）：
// 导航只有 作业 / 成绩 / 错题本 / 自主练习 四项；作答页是从一份作业进去的壳外专注模式，不占导航
// （设计稿裁定：原占位路由 /answering 删除，/results 从「批改结果」改为「成绩」= 已出分列表）。
// 业务页按路由懒加载（09c 规格 11.4 同一口径：KaTeX 只跟着用到它的页面走）。
const router = createBrowserRouter(
  [
    { path: "auth/callback", element: <CallbackPage /> },
    // 作答专注模式：壳外兄弟路由，自己包一层 <RequireAuth>（照教师端审核台 / 打印页的写法）。
    {
      path: "assignments/:submissionId",
      lazy: async () => {
        const { AnsweringPage } = await import("./features/answering");
        return {
          element: (
            <RequireAuth app="student" fallback={<LoginTransition />}>
              <AnsweringPage />
            </RequireAuth>
          ),
        };
      },
    },
    {
      element: (
        <RequireAuth app="student" fallback={<LoginTransition />}>
          <ShellLayout />
        </RequireAuth>
      ),
      children: [
        { index: true, lazy: async () => ({ Component: (await import("./features/assignments")).AssignmentsPage }) },
        { path: "results", lazy: async () => ({ Component: (await import("./features/results")).ResultsPage }) },
        {
          path: "assignments/:submissionId/result",
          lazy: async () => ({ Component: (await import("./features/results")).ResultPage }),
        },
        {
          path: "assignments/:submissionId/retries",
          lazy: async () => ({ Component: (await import("./features/retry")).RetryPage }),
        },
        { path: "mistakes", lazy: async () => ({ Component: (await import("./features/mistakes")).MistakesPage }) },
        { path: "practice", lazy: async () => ({ Component: (await import("./features/practice")).PracticePage }) },
        {
          path: "practice/:sessionId",
          lazy: async () => ({ Component: (await import("./features/practice")).PracticeSessionPage }),
        },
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
