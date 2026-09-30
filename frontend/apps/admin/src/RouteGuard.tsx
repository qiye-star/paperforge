/**
 * 路由级守卫：这个路径对当前使用者类型不开放时，渲染无权限页而不是页面本体
 * （校管手输 `/health` 之类的运营地址）。**这只是体验层**，后端对每个端点独立校验。
 */
import { EmptyState } from "@jianti/ui";
import type { ReactNode } from "react";
import { Link } from "react-router";

import { useAudience } from "./audience";
import { canOpen } from "./nav";

export function NoAccessPage({ notFound = false }: { notFound?: boolean }) {
  return (
    <div className="page-shell" data-no-access="">
      <EmptyState
        title={notFound ? "页面不存在" : "没有权限访问这个页面"}
        description={notFound ? "这个地址没有对应的页面，请从左侧菜单进入。" : "当前账号的身份不能使用这个功能，请从左侧菜单进入。"}
        action={
          <Link className="btn" to="/">
            回到概览
          </Link>
        }
      />
    </div>
  );
}

export function RouteGuard({ path, children }: { path: string; children: ReactNode }) {
  const audience = useAudience();
  if (!audience) return null;
  if (!canOpen(audience, path)) return <NoAccessPage />;
  return children;
}
