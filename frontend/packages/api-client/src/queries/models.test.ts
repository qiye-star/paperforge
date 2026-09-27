/**
 * 模型配置与用量查询模块的请求形状（docs/rebuild/10c）。只测纯异步函数，不引入 React/DOM；
 * `fetch` 用 stub，不发真实网络请求。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import {
  createModelProfile,
  deleteModelProfile,
  discoverModels,
  discoverStoredModels,
  fetchModelPresets,
  setDefaultModelProfile,
  testModelProfile,
  updateModelProfile,
} from "./models";
import { fetchQuotaStatus, fetchUsageRecords, fetchUsageSummary } from "./usage";
import { resolveActiveRole } from "./useShellSession";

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
      if (status === 204) return new Response(null, { status });
      return new Response(JSON.stringify(responseBody), {
        status,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return calls;
}

const method = (call: FetchCall) => (call.init.method ?? "GET").toUpperCase();
const body = (call: FetchCall) => JSON.parse(String(call.init.body));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("模型配置", () => {
  it("GET /models/presets", async () => {
    const calls = stubFetch({ items: [], usdToCnyRate: 7.2, catalogFetchedAt: null });
    await fetchModelPresets();
    expect([calls[0]!.url, method(calls[0]!)]).toEqual(["/api/models/presets", "GET"]);
  });

  it("POST /models 与 PATCH /models/{id} 带 JSON body", async () => {
    const calls = stubFetch({ id: "p-1" });
    await createModelProfile({
      displayName: "千问",
      provider: "openai-chat-completions",
      scope: "personal",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      model: "qwen-vl-max",
      apiKey: "sk-x",
      isMultimodal: true,
      timeoutMs: 90000,
    });
    await updateModelProfile("p/1", { inputPricePerMillion: null });
    expect([calls[0]!.url, method(calls[0]!)]).toEqual(["/api/models", "POST"]);
    expect(body(calls[0]!).model).toBe("qwen-vl-max");
    expect([calls[1]!.url, method(calls[1]!)]).toEqual(["/api/models/p%2F1", "PATCH"]);
    expect(body(calls[1]!)).toEqual({ inputPricePerMillion: null });
  });

  it("DELETE 返回 204 空 body 不报错", async () => {
    const calls = stubFetch(null, 204);
    await expect(deleteModelProfile("p-1")).resolves.toBeUndefined();
    expect([calls[0]!.url, method(calls[0]!)]).toEqual(["/api/models/p-1", "DELETE"]);
  });

  it("PUT /models/default 与 POST /models/{id}/test", async () => {
    const calls = stubFetch({ profileId: null, ok: true, message: "ok" });
    await setDefaultModelProfile(null);
    await testModelProfile("p-1");
    expect([calls[0]!.url, method(calls[0]!), body(calls[0]!)]).toEqual(["/api/models/default", "PUT", { profileId: null }]);
    expect([calls[1]!.url, method(calls[1]!)]).toEqual(["/api/models/p-1/test", "POST"]);
  });

  it("拉取模型列表：表单 Key 走 body，已存 Key 只带配置 id", async () => {
    const calls = stubFetch({ listed: true, warningCode: null, items: [], usdToCnyRate: 7.2, catalogFetchedAt: null });
    await discoverModels({ provider: "openai-chat-completions", baseUrl: "https://a.example.com/v1", apiKey: "sk-x" });
    await discoverStoredModels("p-1");
    expect([calls[0]!.url, method(calls[0]!)]).toEqual(["/api/models/discover", "POST"]);
    expect(body(calls[0]!).apiKey).toBe("sk-x");
    expect([calls[1]!.url, method(calls[1]!), calls[1]!.init.body]).toEqual(["/api/models/p-1/discover", "POST", undefined]);
  });
});

describe("模型用量", () => {
  it("GET /usage/summary?month=", async () => {
    const calls = stubFetch({});
    await fetchUsageSummary("2026-09");
    expect(calls[0]!.url).toBe("/api/usage/summary?month=2026-09");
  });

  it("GET /usage 只带非空参数", async () => {
    const calls = stubFetch({ items: [], pagination: {} });
    await fetchUsageRecords({ page: 2, pageSize: 20, month: "2026-09", purpose: undefined });
    await fetchUsageRecords();
    expect(calls[0]!.url).toBe("/api/usage?page=2&pageSize=20&month=2026-09");
    expect(calls[1]!.url).toBe("/api/usage");
  });

  it("GET /usage/quota", async () => {
    const calls = stubFetch({ quotas: [] });
    await fetchQuotaStatus();
    expect(calls[0]!.url).toBe("/api/usage/quota");
  });
});

describe("resolveActiveRole", () => {
  const tenants = [
    { id: "t-1", name: "一中", role: "teacher" },
    { id: "t-2", name: "二中", role: "school_admin" },
  ];

  it("按活跃租户取角色", () => {
    expect(resolveActiveRole(tenants, "t-2")).toBe("school_admin");
    expect(resolveActiveRole(tenants, "t-1")).toBe("teacher");
  });

  it("没有活跃租户或找不到时为 null", () => {
    expect(resolveActiveRole(tenants, null)).toBeNull();
    expect(resolveActiveRole(tenants, "t-9")).toBeNull();
  });
});
