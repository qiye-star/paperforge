/**
 * 管理后台路由表：每个页面都是 lazy 分包，外面套 `<RouteGuard>`（按使用者类型放行）。
 * 路径集合必须与 `nav.ts` 的 `ADMIN_ROUTES` 一一对应（routes.test.tsx 断言）。
 */
import { lazy, Suspense, type ComponentType, type ReactNode } from "react";
import type { RouteObject } from "react-router";

import { AdminGate } from "./auth/AdminGate";
import { CallbackPage } from "./auth/CallbackPage";
import { LoginChoice } from "./auth/LoginChoice";
import { NoAccessPage, RouteGuard } from "./RouteGuard";
import { ShellLayout } from "./ShellLayout";

type PageModule = { default: ComponentType };

export const PAGE_LOADERS: Readonly<Record<string, () => Promise<PageModule>>> = {
  "/": () => import("./features/overview/OverviewPage"),
  "/tenants": () => import("./features/tenants/TenantsPage"),
  "/users": () => import("./features/users/UsersPage"),
  "/classes": () => import("./features/classes/ClassesPage"),
  "/public-bank": () => import("./features/bank/PublicBankPage"),
  "/school-bank": () => import("./features/bank/SchoolBankPage"),
  "/tags": () => import("./features/bank/TagsPage"),
  "/models": () => import("./features/models/ModelsPage"),
  "/byok": () => import("./features/models/ByokPage"),
  "/quotas": () => import("./features/quotas/QuotasPage"),
  "/billing": () => import("./features/billing/BillingPage"),
  "/reports": () => import("./features/reports/ReportsPage"),
  "/health": () => import("./features/health/HealthPage"),
  "/presets": () => import("./features/presets/PresetsPage"),
  "/audit": () => import("./features/audit/AuditPage"),
};

function guarded(path: string, load: () => Promise<PageModule>): ReactNode {
  const Page = lazy(load);
  return (
    <RouteGuard path={path}>
      <Suspense fallback={null}>
        <Page />
      </Suspense>
    </RouteGuard>
  );
}

export function buildAdminRoutes(): RouteObject[] {
  return [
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
        ...Object.entries(PAGE_LOADERS).map(([path, load]): RouteObject =>
          path === "/" ? { index: true, element: guarded(path, load) } : { path: path.slice(1), element: guarded(path, load) },
        ),
        { path: "*", element: <NoAccessPage notFound /> },
      ],
    },
  ];
}
