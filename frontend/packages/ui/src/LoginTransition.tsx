import { DotGridBackdrop } from "./DotGridBackdrop";

/**
 * `<RequireAuth>` 未登录时的品牌化过渡页（`fallback` prop），替代默认的空白页。
 * `guard.tsx` 本身不知道、也不需要知道这个组件的存在——它只是调用方传进去的 `fallback`。
 */
export function LoginTransition() {
  return (
    <div className="login-transition">
      <DotGridBackdrop className="login-transition-backdrop" />
      <div className="login-transition-content">
        <div className="login-transition-mark">卷</div>
        <strong>正在为你连接登录</strong>
        <p>卷匠正在跳转到学校账号中心，请稍候…</p>
        <div className="login-transition-dots">
          <i />
          <i />
          <i />
        </div>
      </div>
    </div>
  );
}
