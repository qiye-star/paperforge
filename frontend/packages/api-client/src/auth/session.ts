/**
 * 登录会话：access token 存**内存**（不进 localStorage/sessionStorage），
 * refresh token 是后端下发的 httpOnly cookie，这里完全看不到它（docs/rebuild/05 §3.2：
 * localStorage 存 access token 有 XSS 风险）。
 *
 * 提供两种刷新触发方式：
 * 1. **到期前主动刷新**——`setSession()` 之后按 `expiresIn` 排一个定时器，提前
 *    `REFRESH_MARGIN_MS` 触发，用户几乎不会撞见"请求发出去时 token 刚好过期"。
 * 2. **`silentRefresh()` 这个原语**——留给 docs/rebuild/09 的通用 `http.ts` 在收到 401
 *    时调用一次再重试（05 §3.2「token 过期后能自动刷新，用户无感」）。09 之前没有
 *    通用客户端，只有主动刷新在生效；两者共用同一份状态，不冲突。
 */

import { fetchMe, refreshAccessToken } from "./client";
import type { AppKeyValue, ExchangeResponse, MembershipOut, UserOut } from "./types";

export interface SessionState {
  accessToken: string;
  expiresAtEpochMs: number;
  user: UserOut;
  tenants: MembershipOut[];
  activeTenantId: string | null;
}

/** 到期前这么多毫秒就主动刷新，留出请求往返与时钟误差的余量。 */
const REFRESH_MARGIN_MS = 60_000;

let currentApp: AppKeyValue | null = null;
let state: SessionState | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<(state: SessionState | null) => void>();

export function getSession(): SessionState | null {
  return state;
}

export function getAccessToken(): string | null {
  return state?.accessToken ?? null;
}

export function getActiveTenantId(): string | null {
  return state?.activeTenantId ?? null;
}

/**
 * 当前会话是从哪个 `AppKeyValue` 登录建立的（`setSession()` 时记下的 `currentApp`）。
 * admin 端有两个认证池（`admin`/`admin-ops`），`logout(app, ...)` 需要知道传哪个值，
 * 不能像 teacher/student 那样硬编码一个固定的 app 字面量。
 */
export function getSessionApp(): AppKeyValue | null {
  return currentApp;
}

/** 切换当前请求要带的 `X-Tenant-Id`（docs/rebuild/05 §3.2：一个教师可能兼任多校）。 */
export function setActiveTenantId(tenantId: string): void {
  if (!state) return;
  if (!state.tenants.some((membership) => membership.tenantId === tenantId)) {
    throw new Error("不能切换到一个自己不属于的空间");
  }
  state = { ...state, activeTenantId: tenantId };
  notify();
}

/** 订阅会话变化（登录/刷新/登出），返回取消订阅函数。给 `guard.tsx` 的 `useEffect` 用。 */
export function subscribeSession(listener: (state: SessionState | null) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(): void {
  for (const listener of listeners) listener(state);
}

/** 登录（`/auth/exchange`）成功后调用，建立一份全新的会话。 */
export function setSession(app: AppKeyValue, result: ExchangeResponse): void {
  currentApp = app;
  clearRefreshTimer();
  state = {
    accessToken: result.accessToken,
    expiresAtEpochMs: Date.now() + result.expiresIn * 1000,
    user: result.user,
    tenants: result.tenants,
    activeTenantId: result.tenants[0]?.tenantId ?? null,
  };
  scheduleRefresh();
  notify();
}

export function clearSession(): void {
  // 会话被清掉（登出 / 刷新失败）之后，之前那次「恢复成功」的缓存不能再用，否则 <RequireAuth>
  // 拿到缓存的 true 就不跳登录，页面卡住。
  restoreAttempt = null;
  currentApp = null;
  clearRefreshTimer();
  state = null;
  notify();
}

function scheduleRefresh(): void {
  if (!state || !currentApp) return;
  const delay = Math.max(state.expiresAtEpochMs - Date.now() - REFRESH_MARGIN_MS, 0);
  refreshTimer = setTimeout(() => {
    void silentRefresh();
  }, delay);
}

function clearRefreshTimer(): void {
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
}

/**
 * 用 httpOnly cookie 换一个新 access token。成功返回 `true` 并原地更新会话
 * （不动 user/tenants——那两项只在 exchange/refresh 时后端才会重新给，这里的
 * refresh 端点只返回新 token，见 jianti_api/routers/auth.py 的 RefreshResponse）；
 * 失败（cookie 没有/已失效）清空会话并返回 `false`，调用方应据此跳回登录页。
 */
export async function silentRefresh(): Promise<boolean> {
  if (!currentApp) return false;
  try {
    const result = await refreshAccessToken(currentApp);
    if (!state) return false;
    state = { ...state, accessToken: result.accessToken, expiresAtEpochMs: Date.now() + result.expiresIn * 1000 };
    scheduleRefresh();
    notify();
    return true;
  } catch {
    clearSession();
    return false;
  }
}

/** 本次页面加载里正在进行 / 已经结束的那一次恢复（按 app 记）。 */
let restoreAttempt: { app: AppKeyValue; promise: Promise<boolean> } | null = null;

/**
 * 整页刷新之后用 httpOnly 刷新 cookie 静默恢复登录：`POST /auth/refresh` 换 access token →
 * `GET /auth/me` 取用户与成员身份 → `setSession()`。成功返回 true；没有 cookie、cookie 过期、
 * 断网都返回 false（不抛），调用方（`<RequireAuth>`）再去 Casdoor 走完整登录。
 *
 * 13 阶段真实栈验收发现的缺口：access token 只存内存，之前 `<RequireAuth>` 在内存里没有会话时
 * 直接跳 Casdoor，刷新 cookie 从来没被用来恢复——三个端每按一次 F5 都要重新登录。
 *
 * 同一次页面加载、同一个 app 只试一次：并发调用共用一个 promise（StrictMode 双跑 effect），
 * 失败过也不再重试（否则在跳 Casdoor 之前会反复打刷新端点）。
 */
export function restoreSession(app: AppKeyValue): Promise<boolean> {
  if (restoreAttempt && restoreAttempt.app === app) return restoreAttempt.promise;
  const promise = (async () => {
    try {
      const refreshed = await refreshAccessToken(app);
      const me = await fetchMe(refreshed.accessToken);
      setSession(app, { accessToken: refreshed.accessToken, expiresIn: refreshed.expiresIn, user: me.user, tenants: me.tenants });
      return true;
    } catch {
      return false;
    }
  })();
  restoreAttempt = { app, promise };
  return promise;
}

/** 仅供测试：把内部状态重置为初始值，避免测试之间互相污染。 */
export function __resetSessionForTests(): void {
  restoreAttempt = null;
  currentApp = null;
  clearRefreshTimer();
  state = null;
  listeners.clear();
}
