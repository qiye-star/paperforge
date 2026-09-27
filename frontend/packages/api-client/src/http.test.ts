import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "./errors";
import { apiFetch, apiFetchJson } from "./http";

vi.mock("./auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { getAccessToken, getActiveTenantId, silentRefresh } from "./auth/session";

function problemResponse(init: { status: number; code: string; retryable?: boolean; retryAfter?: string }): Response {
  const body = {
    type: `https://jianti.app/errors/${init.code}`,
    title: "错误",
    status: init.status,
    code: init.code,
    detail: "出错了",
    instance: "/test",
    requestId: "req-1",
    retryable: init.retryable ?? false,
  };
  const headers = new Headers({ "content-type": "application/problem+json" });
  if (init.retryAfter) headers.set("retry-after", init.retryAfter);
  return new Response(JSON.stringify(body), { status: init.status, headers });
}

describe("apiFetch", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(getAccessToken).mockReturnValue(null);
    vi.mocked(getActiveTenantId).mockReturnValue(null);
    vi.mocked(silentRefresh).mockResolvedValue(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("GET 请求自动带 Authorization 与 X-Tenant-Id", async () => {
    vi.mocked(getAccessToken).mockReturnValue("token-123");
    vi.mocked(getActiveTenantId).mockReturnValue("tenant-abc");
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await apiFetch("/documents");

    // `fetchMock` 是无参 `vi.fn(async () => ...)`，`mock.calls[0]` 的类型是 `[] | undefined`；
    // 直接 `as [string, RequestInit]` 会被 tsc 判为非法断言（TS2352）。测试里确认调用参数
    // 的形状需要先经过 `unknown`——运行时行为与断言语义都不变。
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/documents");
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("Bearer token-123");
    expect(headers.get("X-Tenant-Id")).toBe("tenant-abc");
  });

  it("body.retryable === true 时重试直到成功", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(problemResponse({ status: 503, code: "service_unavailable", retryable: true }))
      .mockResolvedValueOnce(problemResponse({ status: 503, code: "service_unavailable", retryable: true }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const promise = apiFetch("/documents");
    await vi.runAllTimersAsync();
    const response = await promise;

    expect(response.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("501 not_implemented（retryable: false）不重试，直接抛 ApiError", async () => {
    const fetchMock = vi.fn(async () => problemResponse({ status: 501, code: "not_implemented", retryable: false }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(apiFetch("/tenant/settings")).rejects.toMatchObject({ code: "not_implemented", status: 501 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("尊重 Retry-After 头（秒数）", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(problemResponse({ status: 429, code: "rate_limited", retryable: true, retryAfter: "2" }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const promise = apiFetch("/documents");
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await promise;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("达到 maxAttempts 后抛出最后一次的 ApiError", async () => {
    const fetchMock = vi.fn(async () => problemResponse({ status: 500, code: "internal_error", retryable: true }));
    vi.stubGlobal("fetch", fetchMock);

    const promise = apiFetch("/documents", { maxAttempts: 3 });
    const assertion = expect(promise).rejects.toBeInstanceOf(ApiError);
    await vi.runAllTimersAsync();
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("POST 默认不重试（未显式声明幂等）", async () => {
    const fetchMock = vi.fn(async () => problemResponse({ status: 503, code: "service_unavailable", retryable: true }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(apiFetch("/documents", { method: "POST" })).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("POST 显式 idempotent: true 时按幂等请求重试", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(problemResponse({ status: 503, code: "service_unavailable", retryable: true }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const promise = apiFetch("/documents", { method: "POST", idempotent: true });
    await vi.runAllTimersAsync();
    await promise;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("401 时 silentRefresh 成功后重发原请求，不占重试预算", async () => {
    vi.mocked(silentRefresh).mockResolvedValue(true);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("{}", { status: 401 }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await apiFetch("/documents", { method: "POST" });

    expect(response.ok).toBe(true);
    expect(silentRefresh).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("401 时 silentRefresh 失败，直接抛出 401 的 ApiError", async () => {
    vi.mocked(silentRefresh).mockResolvedValue(false);
    const fetchMock = vi.fn(async () => problemResponse({ status: 401, code: "unauthenticated" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(apiFetch("/documents")).rejects.toMatchObject({ code: "unauthenticated", status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("apiFetchJson 解析成功响应体", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ teacherMode: "personal" }), { status: 200 })));
    const result = await apiFetchJson<{ teacherMode: string }>("/tenant/settings");
    expect(result).toEqual({ teacherMode: "personal" });
  });

  it("带 AbortController 的 GET 在 fetch 抛 AbortError 时立即 reject，fetch 只被调用一次（不等退避）", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn(async () => {
      throw new DOMException("aborted", "AbortError");
    });
    vi.stubGlobal("fetch", fetchMock);

    const promise = apiFetch("/questions", { signal: controller.signal });
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
