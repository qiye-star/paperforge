import { RequireAuth } from "@jianti/api-client";
import { BentoCard, ClickSpark, GlareHover, LoginTransition, PlaceholderPage } from "@jianti/ui";
import "@jianti/ui/styles/globals.css";
import { createBrowserRouter, Link, RouterProvider } from "react-router";

import { CallbackPage } from "./auth/CallbackPage";
import { ShellLayout } from "./ShellLayout";

/**
 * 工作台首页——"卷匠"改版落地（示例数字是占位数据，10~12 阶段接入真实统计端点后替换，
 * 不是用户的真实数据，见下方 `.workbench-note`）。
 */
function Home() {
  return (
    <div className="page-shell">
      <div className="workbench-head">
        <h1 className="workbench-headline">把每一道题，磨成手艺</h1>
        <p className="workbench-sub">汇总待批改、题库动态与最近试卷，一眼看清今天要做的事。</p>
      </div>

      <GlareHover>
        <ClickSpark sparkColor="#ffffff">
          <Link to="/bank" className="hero-cta">
            <span className="hero-cta-text">
              <strong>从一份 PDF 开始</strong>
              <span>上传试卷，卷匠帮你识别题目、划好边界，审核通过即入库</span>
            </span>
            <span className="hero-cta-action">上传试卷</span>
          </Link>
        </ClickSpark>
      </GlareHover>

      <div className="bento-row">
        <BentoCard category="待批改" value="12" unit="份" description="九年级(2)班周测 3 份" />
        <BentoCard category="题库总量" value="486" unit="道题" description="本周新增 63 题" />
        <BentoCard category="本周制卷" value="3" unit="份" description="1 份进入打印前校对" />
      </div>
      <p className="workbench-note">示例数据 · 10~12 阶段接入真实统计后自动更新</p>

      <ul className="workspace-ledger">
        <li>
          <span className="ledger-mark">✓</span>
          <div className="ledger-body">
            <strong>已通过审核：函数与导数</strong>
            <span>12 道题，2 处坐标校正</span>
          </div>
        </li>
        <li>
          <span className="ledger-mark">2</span>
          <div className="ledger-body">
            <strong>生成变式：三角函数应用</strong>
            <span>4 道候选，等待采用</span>
          </div>
          <span className="ledger-count">4</span>
        </li>
        <li>
          <span className="ledger-mark">3</span>
          <div className="ledger-body">
            <strong>新增题库来源：2024 届期末真题</strong>
            <span>已入库 63 题</span>
          </div>
        </li>
      </ul>
    </div>
  );
}

const router = createBrowserRouter([
  // 回调页必须在 <RequireAuth> 之外：这一步本身就是"还没登录"时发生的。
  { path: "/auth/callback", element: <CallbackPage /> },
  {
    // 没有 path：纯布局路由，子路由匹配到什么，这一层就渲染什么——这也是 12 阶段真正的
    // 打印页要遵循的模式：注册成这棵树之外的兄弟路由，不是靠 AppShell 内部判断 pathname。
    element: (
      <RequireAuth app="teacher" fallback={<LoginTransition />}>
        <ShellLayout />
      </RequireAuth>
    ),
    children: [
      { index: true, element: <Home /> },
      { path: "bank", element: <PlaceholderPage title="题库" /> },
      { path: "papers/new", element: <PlaceholderPage title="制卷" /> },
      { path: "papers", element: <PlaceholderPage title="卷库" /> },
      { path: "classes", element: <PlaceholderPage title="班级学生" /> },
      { path: "assignments", element: <PlaceholderPage title="作业批改" /> },
      { path: "settings/models", element: <PlaceholderPage title="模型配置" /> },
      { path: "settings/usage", element: <PlaceholderPage title="模型用量" /> },
    ],
  },
]);

export function App() {
  return <RouterProvider router={router} />;
}
