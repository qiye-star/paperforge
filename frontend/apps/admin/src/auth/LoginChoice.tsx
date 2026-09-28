/**
 * 管理后台未登录时的落地页——**不是**自动跳 Casdoor（`<RequireAuth>` 那一套对 admin 不适用）。
 * admin 有两个认证池（`jianti-biz`/学校管理员、`jianti-ops`/平台运营），必须让用户先选，
 * 见 `apps/admin/CLAUDE.md`"两类使用者"与 `login.ts` 顶部注释。
 *
 * `returnTo` 从 `AdminGate` 用路由 state 传过来（不是 `window.location`，否则 basename
 * 会被算两次，见 App.tsx 里的说明）。外观与教师端的登录过渡页同一张卡片（docs/rebuild/09b 第四节）。
 */
import { startLogin } from "@jianti/api-client";
import { BrandLockup, EmptyState } from "@jianti/ui";
import { useLocation } from "react-router";

interface LoginChoiceLocationState {
  returnTo?: string;
}

export function LoginChoice() {
  const location = useLocation();
  const returnTo = (location.state as LoginChoiceLocationState | null)?.returnTo ?? "/";

  return (
    <div className="login-transition">
      <div className="login-transition-card">
        <BrandLockup markSize={56} />
        <h1>卷匠 · 管理后台</h1>
        <EmptyState title="请选择登录身份。" />
        <div className="login-transition-actions">
          <button type="button" className="btn btn-primary" onClick={() => void startLogin("admin", returnTo)}>
            学校管理员登录
          </button>
          <button type="button" className="btn" onClick={() => void startLogin("admin-ops", returnTo)}>
            平台运营登录
          </button>
        </div>
      </div>
    </div>
  );
}
