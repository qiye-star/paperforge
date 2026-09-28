/**
 * `/auth/*` 端点的最小 fetch 封装——**只服务登录流程本身**，不是通用的 HTTP 客户端。
 *
 * 通用客户端（baseURL、Bearer token 自动附加、401 自动刷新重试、指数退避）是
 * docs/rebuild/09 第三节的 `http.ts`，而且那个客户端要依赖这里的 `session.ts` 才能拿到
 * token——反过来，登录/换 token/刷新这几步发生在"还没有 session"的时候，不能等
 * `http.ts` 存在才能用。两者是先有鸡还是先有蛋的关系，所以这里单独开一个只认识
 * `/auth/*` 五个端点的小客户端，09 落地后两边不冲突：业务请求走 `http.ts`，
 * 登录相关请求继续走这里。
 *
 * 错误处理也是最小化的（抛 `Error`，不是 09 会定义的 `ApiError`），因为这几个端点
 * 目前只在 auth 模块内部消费，还没有业务代码需要按 `error.code` 分支。
 */

import type {
  AppKeyValue,
  AuthConfigResponse,
  ExchangeResponse,
  MeResponse,
  RefreshResponse,
} from "./types";

const AUTH_BASE = "/api/auth";

async function parseJsonOrThrow<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let detail = `请求失败（HTTP ${response.status}）`;
    try {
      const body: unknown = await response.json();
      if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string") {
        detail = body.detail;
      }
    } catch {
      // 非 JSON 错误体（比如 502），保留上面的默认文案。
    }
    throw new Error(detail);
  }
  return (await response.json()) as T;
}

export async function fetchAuthConfig(): Promise<AuthConfigResponse> {
  const response = await fetch(`${AUTH_BASE}/config`);
  return parseJsonOrThrow<AuthConfigResponse>(response);
}

export interface ExchangeCodePayload {
  app: AppKeyValue;
  code: string;
  codeVerifier: string;
  redirectUri: string;
}

export async function exchangeCode(payload: ExchangeCodePayload): Promise<ExchangeResponse> {
  const response = await fetch(`${AUTH_BASE}/exchange`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // 接住 Set-Cookie 里的 httpOnly refresh token（docs/rebuild/05 §3.2）。
    credentials: "include",
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow<ExchangeResponse>(response);
}

export async function refreshAccessToken(app: AppKeyValue): Promise<RefreshResponse> {
  const response = await fetch(`${AUTH_BASE}/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include", // 读 httpOnly cookie，不需要 Authorization 头
    body: JSON.stringify({ app }),
  });
  return parseJsonOrThrow<RefreshResponse>(response);
}

export interface LogoutResult {
  logoutUrl: string | null;
}

/**
 * `idTokenHint` 传当前的 access token：Casdoor 只有带着它才会把浏览器重定向回本站（它按 access token
 * 查自己的令牌表），不带就只回一段 JSON、浏览器卡在 Casdoor 上。没有 token 时后端返回 `logoutUrl = null`。
 */
export async function requestLogout(
  app: AppKeyValue,
  returnTo: string,
  idTokenHint: string | null = null,
): Promise<LogoutResult> {
  const response = await fetch(`${AUTH_BASE}/logout`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(idTokenHint ? { app, returnTo, idTokenHint } : { app, returnTo }),
  });
  return parseJsonOrThrow<LogoutResult>(response);
}

export async function fetchMe(accessToken: string): Promise<MeResponse> {
  const response = await fetch(`${AUTH_BASE}/me`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  return parseJsonOrThrow<MeResponse>(response);
}
