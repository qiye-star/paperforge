import { RequireAuth } from "@jianti/api-client";
import { EducationScopeProvider, LoginTransition, PlaceholderPage } from "@jianti/ui";
import "@jianti/ui/styles/globals.css";
import { createBrowserRouter, RouterProvider } from "react-router";

import { CallbackPage } from "./auth/CallbackPage";
import { BankPage } from "./features/bank";
import { PaperBuilderPage, PaperLibraryPage, PrintPage } from "./features/papers";
import { REVIEW_ROUTE_PATH, ReviewPage } from "./features/review";
import { ModelSettingsPage } from "./features/settings/models/ModelSettingsPage";
import { UploadPage } from "./features/upload/UploadPage";
import { ShellLayout } from "./ShellLayout";

const router = createBrowserRouter([
  // 回调页必须在 <RequireAuth> 之外：这一步本身就是"还没登录"时发生的。
  { path: "/auth/callback", element: <CallbackPage /> },
  // 打印页是壳外裸路由（docs/rebuild/12 Task 13、契约裁定 R19）：教师从组卷页新开标签页打印，
  // 不该带着侧栏一起印出来。跟 REVIEW_ROUTE_PATH 一样自己包一层 <RequireAuth>，声明在壳路由之前。
  {
    path: "/papers/:paperId/print",
    element: (
      <RequireAuth app="teacher" fallback={<LoginTransition />}>
        <PrintPage variant="student" />
      </RequireAuth>
    ),
  },
  {
    path: "/papers/:paperId/print/answers",
    element: (
      <RequireAuth app="teacher" fallback={<LoginTransition />}>
        <PrintPage variant="answers" />
      </RequireAuth>
    ),
  },
  // docs/rebuild/12 R19：组卷工作台是壳外全屏路由（照 J-Builder），声明在壳路由之前；壳外没有 AppShell 提供
  // 教学范围，自己包 `EducationScopeProvider`（新卷的学科 / 学段取它）。
  {
    path: "/papers/new",
    element: (
      <RequireAuth app="teacher" fallback={<LoginTransition />}>
        <EducationScopeProvider>
          <PaperBuilderPage />
        </EducationScopeProvider>
      </RequireAuth>
    ),
  },
  {
    path: "/papers/:paperId",
    element: (
      <RequireAuth app="teacher" fallback={<LoginTransition />}>
        <EducationScopeProvider>
          <PaperBuilderPage />
        </EducationScopeProvider>
      </RequireAuth>
    ),
  },
  {
    // 没有 path：纯布局路由，子路由匹配到什么，这一层就渲染什么——这也是 12 阶段真正的
    // 打印页要遵循的模式：注册成这棵树之外的兄弟路由，不是靠 AppShell 内部判断 pathname。
    element: (
      <RequireAuth app="teacher" fallback={<LoginTransition />}>
        <ShellLayout />
      </RequireAuth>
    ),
    children: [
      // 上传工作台就是首页（docs/plan/10 §2.2、契约裁定 #10：`/` → 上传工作台，
      // `/documents/:documentId/review` → 审核工作台）。
      { index: true, element: <UploadPage /> },
      // docs/rebuild/11：题库（检索状态在 URL 里，`/bank?q=…&type=…&folderId=…&page=…`）。
      { path: "bank", element: <BankPage /> },
      // docs/rebuild/12 Task 14：试卷库（文件夹 / 检索 / 排序 / 视图 / 选中都在 URL 里）。
      { path: "papers", element: <PaperLibraryPage /> },
      { path: "classes", element: <PlaceholderPage title="班级学生" /> },
      { path: "assignments", element: <PlaceholderPage title="作业批改" /> },
      // docs/rebuild/10c。用量页懒加载：Recharts 只在这一页用，不进上传工作台的首屏包。
      { path: "settings/models", element: <ModelSettingsPage /> },
      {
        path: "settings/usage",
        lazy: async () => ({
          Component: (await import("./features/settings/usage/ModelUsagePage")).ModelUsagePage,
        }),
      },
    ],
  },
  {
    // 审核工作台是**整屏**路由：它自己就是 `.review-layout`（100vh 的三栏工作台），套进
    // AppShell 会变成"壳里再放一个满屏窗口"。所以按上面那条注释的模式注册成布局路由的**兄弟**
    // ——在 shell 之外，但仍在 `<RequireAuth>` 之内（未登录必须照样弹登录页，不能因为绕过
    // shell 就绕过鉴权）。
    path: REVIEW_ROUTE_PATH,
    element: (
      <RequireAuth app="teacher" fallback={<LoginTransition />}>
        <ReviewPage />
      </RequireAuth>
    ),
  },
]);

export function App() {
  return <RouterProvider router={router} />;
}
