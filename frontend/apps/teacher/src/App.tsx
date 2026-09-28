import { RequireAuth } from "@jianti/api-client";
import { EducationScopeProvider, LoginTransition } from "@jianti/ui";
import "@jianti/ui/styles/globals.css";
import { createBrowserRouter, RouterProvider } from "react-router";

import { CallbackPage } from "./auth/CallbackPage";
import { REVIEW_ROUTE_PATH } from "./features/review/reviewPaths";
import { UploadPage } from "./features/upload/UploadPage";
import { ShellLayout } from "./ShellLayout";

const router = createBrowserRouter([
  // 回调页必须在 <RequireAuth> 之外：这一步本身就是"还没登录"时发生的。
  { path: "/auth/callback", element: <CallbackPage /> },
  // 打印页是壳外裸路由（docs/rebuild/12 Task 13、契约裁定 R19）：教师从组卷页新开标签页打印，
  // 不该带着侧栏一起印出来。跟 REVIEW_ROUTE_PATH 一样自己包一层 <RequireAuth>，声明在壳路由之前。
  {
    path: "/papers/:paperId/print",
    lazy: async () => {
      const { PrintPage } = await import("./features/papers/PrintPage");
      return {
        element: (
          <RequireAuth app="teacher" fallback={<LoginTransition />}>
            <PrintPage variant="student" />
          </RequireAuth>
        ),
      };
    },
  },
  {
    path: "/papers/:paperId/print/answers",
    lazy: async () => {
      const { PrintPage } = await import("./features/papers/PrintPage");
      return {
        element: (
          <RequireAuth app="teacher" fallback={<LoginTransition />}>
            <PrintPage variant="answers" />
          </RequireAuth>
        ),
      };
    },
  },
  // 页面组件按路由懒加载（09c 规格 11.4），鉴权包裹不变。
  // docs/rebuild/12 R19：组卷工作台是壳外全屏路由（照 J-Builder），声明在壳路由之前；壳外没有 AppShell 提供
  // 教学范围，自己包 `EducationScopeProvider`（新卷的学科 / 学段取它）。
  {
    path: "/papers/new",
    lazy: async () => {
      const { PaperBuilderPage } = await import("./features/papers/PaperBuilderPage");
      return {
        element: (
          <RequireAuth app="teacher" fallback={<LoginTransition />}>
            <EducationScopeProvider>
              <PaperBuilderPage />
            </EducationScopeProvider>
          </RequireAuth>
        ),
      };
    },
  },
  {
    path: "/papers/:paperId",
    lazy: async () => {
      const { PaperBuilderPage } = await import("./features/papers/PaperBuilderPage");
      return {
        element: (
          <RequireAuth app="teacher" fallback={<LoginTransition />}>
            <EducationScopeProvider>
              <PaperBuilderPage />
            </EducationScopeProvider>
          </RequireAuth>
        ),
      };
    },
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
      // 09c 规格 11.4：题库、模型设置、审核台都按路由懒加载，入口 chunk 只留上传工作台（首页）与外壳——
      // KaTeX（MathText）只有题库与审核台用，跟着它们进各自的异步 chunk。
      {
        path: "bank",
        lazy: async () => ({ Component: (await import("./features/bank/BankPage")).BankPage }),
      },
      // docs/rebuild/12 Task 14：试卷库（文件夹 / 检索 / 排序 / 视图 / 选中都在 URL 里）。同样按路由懒加载。
      // `/papers/new` 不在这里：它是壳外全屏路由（见上）。
      {
        path: "papers",
        lazy: async () => ({ Component: (await import("./features/papers/PaperLibraryPage")).PaperLibraryPage }),
      },
      // docs/rebuild/13 Task 13：班级学生（视图 / 选中的班在 URL 里：`/classes?view=archived&class=…`）。按路由懒加载。
      {
        path: "classes",
        lazy: async () => ({ Component: (await import("./features/classes/ClassesPage")).ClassesPage }),
      },
      // docs/plan/13 Task 14：作业列表。
      {
        path: "assignments",
        lazy: async () => ({ Component: (await import("./features/assignments/AssignmentsPage")).AssignmentsPage }),
      },
      // docs/plan/13 Task 15/16：批改台（按题目 / 按学生 / 报表三个页签，页签与选中项在 URL 里）。按路由懒加载。
      {
        path: "assignments/:assignmentId",
        lazy: async () => ({ Component: (await import("./features/grading/GradingPage")).GradingPage }),
      },
      // docs/rebuild/10c。用量页懒加载：Recharts 只在这一页用，不进上传工作台的首屏包。
      {
        path: "settings/models",
        lazy: async () => ({
          Component: (await import("./features/settings/models/ModelSettingsPage")).ModelSettingsPage,
        }),
      },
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
    // 只有页面组件懒加载（规格 11.4）：`lazy` 整个交回 `element`，鉴权包裹与改前一模一样。
    path: REVIEW_ROUTE_PATH,
    lazy: async () => {
      const { ReviewPage } = await import("./features/review/ReviewPage");
      return {
        element: (
          <RequireAuth app="teacher" fallback={<LoginTransition />}>
            <ReviewPage />
          </RequireAuth>
        ),
      };
    },
  },
]);

export function App() {
  return <RouterProvider router={router} />;
}
