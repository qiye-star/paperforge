import { BrandLockup } from "./Brand";

/**
 * `RequireAuth` 未登录时的过渡页（docs/rebuild/09b 第四节）：`--bg` 底上一张居中卡片，
 * 标志 + 字标 + 一句说明 + 三个依次变淡的点。不用点阵背景、渐变与特效。
 */
export function LoginTransition() {
  return (
    <div className="login-transition">
      <div className="login-transition-card" role="status" aria-live="polite">
        <BrandLockup markSize={56} />
        <p>正在前往学校账号中心…</p>
        <div className="login-transition-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </div>
      </div>
    </div>
  );
}
