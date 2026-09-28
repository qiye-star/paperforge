/**
 * 登出：清本地会话（内存 access token + 触发后端清 httpOnly cookie），
 * 再看要不要把浏览器也带去 Casdoor 登出（`logoutUrl` 为 `null` 时不需要——
 * 见 `jianti_adapters/auth/oidc.py::logout_url` 的说明：本地会话已经清干净了，
 * 只是 Casdoor 那边的登录态还在，不跳的话下次点登录会免密再登一次）。
 */

import { requestLogout } from "./client";
import { clearSession, getAccessToken } from "./session";
import { safeReturnTo } from "./returnTo";
import type { AppKeyValue } from "./types";

export async function logout(app: AppKeyValue, returnTo = "/"): Promise<void> {
  const target = safeReturnTo(returnTo);
  let logoutUrl: string | null = null;
  try {
    // 先取 token 再清会话：它是 Casdoor 登出的 id_token_hint（见 client.ts::requestLogout）。
    const result = await requestLogout(app, target, getAccessToken());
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
