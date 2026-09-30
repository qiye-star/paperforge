/**
 * 运营配额与账单查询模块的请求形状：路径、方法、请求体、查询参数。
 * 照 `tags.test.ts`：只测纯异步函数，`auth/session` 用假体，`fetch` 打桩。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { ApiError } from "../errors";
import { qk } from "./keys";
import {
  fetchPlatformQuotas,
  fetchPlatformTenantOptions,
  fetchPlatformUsage,
  putTenantQuota,
  removeTenantQuota,
} from "./platformBilling";

interface FetchCall {
  url: string;
  init: RequestInit;
}

function stubFetch(responseBody: unknown, status = 200) {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      return new Response(status === 204 ? null : JSON.stringify(responseBody), {
        status,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("platformBilling 请求形状", () => {
  it("fetchPlatformQuotas：只带有值的查询参数", async () => {
    const calls = stubFetch({ items: [], pagination: { page: 1, pageSize: 30, total: 0, pageCount: 0 } });
    await fetchPlatformQuotas({ page: 2, pageSize: 30, q: "", sort: undefined });
    expect(calls[0]?.url).toBe("/api/platform/quotas?page=2&pageSize=30");
    await fetchPlatformQuotas();
    expect(calls[1]?.url).toBe("/api/platform/quotas");
  });

  it("putTenantQuota：PUT + JSON 体，null 表示不限原样发送", async () => {
    const calls = stubFetch({ period: "month" });
    await putTenantQuota("t-1", "month", {
      maxPages: 5000,
      maxInputTokens: null,
      maxOutputTokens: null,
      maxVariations: 0,
      onExceed: "warn",
    });
    expect(calls[0]?.url).toBe("/api/platform/tenants/t-1/quotas/month");
    expect(calls[0]?.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      maxPages: 5000,
      maxInputTokens: null,
      maxOutputTokens: null,
      maxVariations: 0,
      onExceed: "warn",
    });
  });

  it("removeTenantQuota：DELETE 不带 body，204 不解析 JSON", async () => {
    const calls = stubFetch(null, 204);
    await expect(removeTenantQuota("t-1", "day")).resolves.toBeUndefined();
    expect(calls[0]?.url).toBe("/api/platform/tenants/t-1/quotas/day");
    expect(calls[0]?.init.method).toBe("DELETE");
    expect(calls[0]?.init.body).toBeUndefined();
  });

  it("fetchPlatformUsage：month 必带，tenantId 可选", async () => {
    const calls = stubFetch({ month: "2026-09", items: [], subtotals: [], totals: [] });
    await fetchPlatformUsage("2026-09");
    await fetchPlatformUsage("2026-09", "t-1");
    expect(calls[0]?.url).toBe("/api/platform/usage?month=2026-09");
    expect(calls[1]?.url).toBe("/api/platform/usage?month=2026-09&tenantId=t-1");
  });

  it("fetchPlatformTenantOptions：只保留 id/名称/状态", async () => {
    stubFetch({
      items: [{ id: "t-1", name: "一中", status: "active", kind: "school", userCount: 3 }],
      pagination: { page: 1, pageSize: 100, total: 1, pageCount: 1 },
    });
    await expect(fetchPlatformTenantOptions()).resolves.toEqual([{ id: "t-1", name: "一中", status: "active" }]);
  });

  it("fetchPlatformTenantOptions：超过 100 个租户时逐页取完，不截断", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(url);
        const page = Number(new URL(url, "http://x").searchParams.get("page"));
        const items = page === 1
          ? Array.from({ length: 100 }, (_, i) => ({ id: `t-${i}`, name: `学校${i}`, status: "active" }))
          : [{ id: "t-100", name: "第 101 所", status: "disabled" }];
        return new Response(JSON.stringify({ items, pagination: { page, pageSize: 100, total: 101, pageCount: 2 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const options = await fetchPlatformTenantOptions();
    expect(options).toHaveLength(101);
    expect(options.at(-1)).toEqual({ id: "t-100", name: "第 101 所", status: "disabled" });
    expect(calls).toEqual(["/api/platform/tenants?pageSize=100&page=1", "/api/platform/tenants?pageSize=100&page=2"]);
  });

  it("错误保留 code（业务只认 code）", async () => {
    stubFetch({ code: "validation_failed", detail: "请求参数不合法", status: 422, extra: {} }, 422);
    await expect(putTenantQuota("t-1", "day", { onExceed: "block" })).rejects.toMatchObject({
      code: "validation_failed",
    });
    await expect(putTenantQuota("t-1", "day", { onExceed: "block" })).rejects.toBeInstanceOf(ApiError);
  });
});

describe("platform query keys", () => {
  it("列表 key 以 platformQuotas() 为前缀（改/删配额后整体失效）", () => {
    expect(qk.platformQuotaList({ page: 1 }).slice(0, 2)).toEqual([...qk.platformQuotas()]);
    expect(qk.platformUsage("2026-09")).toEqual(["platform", "usage", "2026-09", null]);
    expect(qk.platformUsage("2026-09", "t")).not.toEqual(qk.platformUsage("2026-09"));
  });

  it("租户下拉 key 在 [\"platform\",\"tenants\"] 失效前缀之下（建 / 删租户后不留旧数据）", () => {
    expect(qk.platformTenantOptions().slice(0, 2)).toEqual(["platform", "tenants"]);
  });
});
