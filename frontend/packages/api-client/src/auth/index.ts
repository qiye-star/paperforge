/**
 * 登录壳的公开入口。docs/rebuild/05 §6：PKCE、登录跳转、回调、session、路由守卫、回跳校验。
 */

export { AuthCallbackError, handleAuthCallback, LOGOUT_STATE } from "./callback";
export { fetchMe } from "./client";
export { startLogin } from "./login";
export { logout } from "./logout";
export { deriveCodeChallenge, generateCodeVerifier, generateState } from "./pkce";
export { safeReturnTo, type SafeReturnToOptions } from "./returnTo";
export { peekPendingAuthApp } from "./storage";
export {
  clearSession,
  getAccessToken,
  getActiveTenantId,
  getSession,
  getSessionApp,
  setActiveTenantId,
  restoreSession,
  silentRefresh,
  subscribeSession,
  type SessionState,
} from "./session";
export type {
  AppKeyValue,
  AuthConfigApp,
  AuthConfigResponse,
  ExchangeResponse,
  MembershipOut,
  MeResponse,
  RefreshResponse,
  UserOut,
} from "./types";
export { RequireAuth, type RequireAuthProps } from "./guard";
