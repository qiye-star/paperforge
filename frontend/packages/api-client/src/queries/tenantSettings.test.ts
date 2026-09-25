/**
 * `GET /tenant/settings` 的回落边界（docs/rebuild/09 第五节，I5）。
 *
 * 只剩一件事要钉死：**只有 501（`not_implemented`，"这个端点还不存在"）才落回 `personal`**。
 * 401/403/500/网络错误都必须原样抛出——静默回落会让一个学校模式的教师在界面里看到个人模式的
 * 题库入口（而他的班级/作业入口整块消失），比一个可见的错误糟得多。
 *
 * 照 `tags.test.ts` 的约定：只测纯异步函数，`fetch` 打桩，`auth/session` 用假体替换。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { ApiError } from "../errors";
import { fetchTenantSettingsWithFallback } from "./tenantSettings";

function rfc7807(status: number, code: string): unknown {
  return {
    type: "about:blank",
    title: code,
    status,
    code,
    detail: `${code} 的中文说明`,
    instance: "/tenant/settings",
    requestId: "req-1",
    retryable: false,
    extra: {},
  };
}

function stubFetch(body: unknown, status = 200): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("fetchTenantSettingsWithFallback", () => {
  it("200：原样返回服务端的 teacherMode", async () => {
    const calls = stubFetch({ teacherMode: "school" });

    await expect(fetchTenantSettingsWithFallback()).resolves.toEqual({ teacherMode: "school" });
    // 只打一次（GET 幂等，成功不重试）。
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("501（not_implemented）：落回 personal", async () => {
    stubFetch(rfc7807(501, "not_implemented"), 501);

    await expect(fetchTenantSettingsWithFallback()).resolves.toEqual({ teacherMode: "personal" });
  });

  it("500：原样抛出，**不**回落（静默回落会渲染出一套错误的界面）", async () => {
    stubFetch(rfc7807(500, "internal_error"), 500);

    await expect(fetchTenantSettingsWithFallback()).rejects.toMatchObject({
      code: "internal_error",
      status: 500,
    });
  });

  it("403：原样抛出（可能只是这次没读到，不是「这个端点不存在」）", async () => {
    stubFetch(rfc7807(403, "forbidden"), 403);

    const error = await fetchTenantSettingsWithFallback().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(403);
    expect((error as ApiError).code).toBe("forbidden");
  });
});
