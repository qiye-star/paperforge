/**
 * 处理 OIDC 回调：校验 state → `POST /auth/exchange` → 落 session → 算出安全的回跳路径。
 * docs/rebuild/05 §3.1 时序图的后半段。
 *
 * 调用方（各 app 的 `/auth/callback` 路由组件）负责在拿到返回值后做实际跳转——这个函数
 * 不碰路由，只做协议层的事，方便三个 app 各自接自己的路由库。
 */

import { exchangeCode } from "./client";
import { safeReturnTo } from "./returnTo";
import { setSession } from "./session";
import { takePendingAuth } from "./storage";
import type { AppKeyValue } from "./types";

export class AuthCallbackError extends Error {}

/**
 * 登出回跳的 `state`：Casdoor 登出后只会重定向到这个端登记过的回调页（带 `?state=`），回调页据此认出
 * 「这是登出回来」而不是一次登录回调。字面值必须与后端 `jianti_adapters/auth/oidc.py::LOGOUT_STATE` 一致。
 */
export const LOGOUT_STATE = "jianti-logout";

/**
 * @param app 当前处理回调的应用
 * @param callbackPath 当前应用的回调路径（如 `/auth/callback`）——同时用作
 *   `redirect_uri` 的一部分（必须与发起授权请求时逐字一致）和 `safeReturnTo` 的
 *   保留路径（不允许回跳到回调页自身，否则会套娃）
 * @param url 浏览器当前地址（回调页自己的 `window.location`）
 * @returns 校验过的、可以安全跳转过去的相对路径
 */
export async function handleAuthCallback(app: AppKeyValue, callbackPath: string, url: URL): Promise<string> {
  const errorParam = url.searchParams.get("error");
  if (errorParam) {
    const description = url.searchParams.get("error_description");
    throw new AuthCallbackError(`登录被拒绝：${description ?? errorParam}`);
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code && state === LOGOUT_STATE) {
    // 登出回来：会话与刷新 cookie 已经清掉，回首页；<RequireAuth> 恢复不了会话，会重新走登录。
    return "/";
  }
  if (!code || !state) {
    throw new AuthCallbackError("回调地址缺少 code 或 state 参数");
  }

  const pending = takePendingAuth(app);
  if (!pending) {
    throw new AuthCallbackError("登录状态已过期或这个回调已经处理过，请重新登录");
  }
  if (pending.state !== state) {
    throw new AuthCallbackError("登录状态校验失败（state 不匹配）");
  }

  const redirectUri = window.location.origin + callbackPath;
  const result = await exchangeCode({ app, code, codeVerifier: pending.codeVerifier, redirectUri });

  setSession(app, result);
  return safeReturnTo(pending.returnTo, { reservedPaths: [callbackPath] });
}
