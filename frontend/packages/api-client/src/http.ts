/**
 * 通用带鉴权 fetch 封装（docs/rebuild/09 第三节）。业务请求都走这里；`/auth/*` 五个端点继续走
 * `auth/client.ts`（发生在"还没有 session"的时候，不能反过来依赖这里，见该文件顶部说明）。
 *
 * - 自动加 `/api` 前缀，附带 `Authorization`/`X-Tenant-Id`（读 `auth/session.ts`）。
 * - 401 时 `silentRefresh()` 一次，成功就用新 token 重发原请求；再 401 就把错误抛出去——
 *   `silentRefresh()` 失败时内部已经 `clearSession()`，订阅着 session 的 `<RequireAuth>`
 *   会据此自动跳登录，这里不需要，也不应该，自己碰路由。
 * - 从旧 `UploadWorkbench.tsx` 的私有 `fetchWithBackoff` 泛化而来的重试：网络异常或后端认为
 *   "重试有意义"（RFC7807 信封的 `retryable` 字段，见 errors.ts）时重试，指数退避、
 *   尊重 `Retry-After`（秒数或 HTTP-date 两种格式都要认）、上限 8 秒、默认最多 5 次。
 *   **只对幂等请求自动重试**——GET/HEAD/PUT/DELETE/OPTIONS 默认幂等，POST/PATCH 需要调用方
 *   用 `idempotent: true` 显式确认幂等后才会重试。
 * - 401 的刷新重试不占用这个重试预算，也不受 `idempotent` 限制：第一次请求在鉴权中间件那层就被
 *   拒绝，业务逻辑根本没跑到，重发从来不是"重复执行同一个操作"。
 */

import { ApiError, parseApiError } from "./errors";
import { getAccessToken, getActiveTenantId, silentRefresh } from "./auth/session";

export interface ApiFetchOptions extends RequestInit {
  /** POST/PATCH 默认不重试；调用方确认这次调用幂等（比如带了幂等键）后显式打开。 */
  idempotent?: boolean;
  maxAttempts?: number;
}

const DEFAULT_MAX_ATTEMPTS = 5;
const MAX_BACKOFF_MS = 8000;
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);
// 501（not_implemented）故意不在这里——"还没实现"不是"过一会就好"，重试没有意义。
// 只有在错误体解析失败（非 JSON，比如反向代理直接吐的裸 502）时才会退回这份状态码启发式；
// 只要后端吐出了正常的 RFC7807 信封，`error.retryable` 才是权威依据。
const RETRYABLE_STATUS_FALLBACK = new Set([408, 425, 429, 500, 502, 503, 504]);

function isIdempotent(method: string, explicit?: boolean): boolean {
  return explicit ?? IDEMPOTENT_METHODS.has(method);
}

function backoffDelayMs(attempt: number, retryAfterHeader: string | null): number {
  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const at = Date.parse(retryAfterHeader);
    if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  }
  return Math.min(MAX_BACKOFF_MS, 500 * 2 ** (attempt - 1));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendOnce(path: string, requestInit: RequestInit): Promise<Response> {
  const headers = new Headers(requestInit.headers);
  const token = getAccessToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const tenantId = getActiveTenantId();
  if (tenantId) headers.set("X-Tenant-Id", tenantId);
  return fetch(`/api${path}`, { ...requestInit, headers });
}

/** 网络异常/可重试的失败重试到底；401 直接原样返回给调用方处理（不占用重试预算）。 */
async function sendWithRetry(path: string, options: ApiFetchOptions): Promise<Response> {
  const { idempotent, maxAttempts = DEFAULT_MAX_ATTEMPTS, ...requestInit } = options;
  const method = (requestInit.method ?? "GET").toUpperCase();
  const retryAllowed = isIdempotent(method, idempotent);

  for (let attempt = 1; ; attempt += 1) {
    let response: Response;
    try {
      response = await sendOnce(path, { ...requestInit, method });
    } catch (networkError) {
      if (requestInit.signal?.aborted || (networkError instanceof DOMException && networkError.name === "AbortError")) {
        throw networkError;                       // 被取消的请求不是网络故障，不重试（题库检索防抖依赖这一条）
      }
      if (!retryAllowed || attempt >= maxAttempts) {
        throw networkError instanceof Error ? networkError : new Error("网络请求失败");
      }
      await sleep(backoffDelayMs(attempt, null));
      continue;
    }

    if (response.ok || response.status === 401) return response;

    const error = await parseApiError(response);
    const canRetry = retryAllowed && attempt < maxAttempts
      && (error ? error.retryable : RETRYABLE_STATUS_FALLBACK.has(response.status));
    if (!canRetry) {
      throw error ?? new ApiError("http_error", response.status, `请求失败（HTTP ${response.status}）`, {});
    }
    await sleep(backoffDelayMs(attempt, response.headers.get("retry-after")));
  }
}

export async function apiFetch(path: string, options: ApiFetchOptions = {}): Promise<Response> {
  const first = await sendWithRetry(path, options);
  if (first.status !== 401) return first;

  const refreshed = await silentRefresh();
  if (!refreshed) {
    throw (await parseApiError(first)) ?? new ApiError("unauthenticated", 401, "请先登录", {});
  }

  const retried = await sendWithRetry(path, options);
  if (retried.status === 401) {
    throw (await parseApiError(retried)) ?? new ApiError("unauthenticated", 401, "请先登录", {});
  }
  return retried;
}

export async function apiFetchJson<T>(path: string, options: ApiFetchOptions = {}): Promise<T> {
  const response = await apiFetch(path, options);
  return (await response.json()) as T;
}

/**
 * 组一个 JSON 请求体——写端点（POST/PUT/PATCH）共用。把 `Content-Type` 与
 * `JSON.stringify` 收在一处，避免每个查询模块各写一遍（漏掉 `Content-Type` 时
 * FastAPI 会把 body 当表单解析，得到一个莫名其妙的 422）。
 */
export function jsonRequest(body: unknown, method: "POST" | "PUT" | "PATCH" = "POST"): ApiFetchOptions {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}
