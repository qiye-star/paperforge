/**
 * 登出：清本地会话（内存 access token + 触发后端清 httpOnly cookie），
 * 再看要不要把浏览器也带去 Casdoor 登出（`logoutUrl` 为 `null` 时不需要——
 * 见 `jianti_adapters/auth/oidc.py::logout_url` 的说明：本地会话已经清干净了，
 * 只是 Casdoor 那边的登录态还在，不跳的话下次点登录会免密再登一次）。
 */

import { refreshAccessToken, requestLogout } from "./client";
import { clearSession, getAccessToken } from "./session";
import { safeReturnTo } from "./returnTo";
import type { AppKeyValue } from "./types";

export async function logout(app: AppKeyValue, returnTo = "/"): Promise<void> {
  const target = safeReturnTo(returnTo);
  let logoutUrl: string | null = null;
  try {
    // Casdoor 按自己的令牌表查 id_token_hint：内存里的 access token 可能已被别处的刷新轮换掉、或已过期，
    // 拿它去登出会落在 Casdoor 的 JSON 报错页（14 阶段真实栈验收）。所以先用 cookie 刷新一次，拿刚签发、
    // 一定在表里的令牌当 hint；刷新失败（cookie 已失效）就不带 hint——后端返回 logoutUrl = null，只清本地会话。
    let hint: string | null = null;
    if (getAccessToken()) {
      try {
        hint = (await refreshAccessToken(app)).accessToken;
      } catch {
        hint = null;
      }
    }
    const result = await requestLogout(app, target, hint);
    logoutUrl = result.logoutUrl;
  } finally {
    // 无论后端调用是否成功，本地状态先清掉——用户点了登出，就不该再被当成已登录。
    clearSession();
  }

  if (logoutUrl) {
    window.location.assign(logoutUrl);
  } else {
    window.location.assign(target);
  }
}
