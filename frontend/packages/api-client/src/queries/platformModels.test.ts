/**
 * 运营端模型池查询模块的请求形状（14-FB2）。只测纯异步函数与 query key，`fetch` 用 stub。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { qk } from "./keys";
import {
  createPlatformModelProfile,
  deletePlatformModelProfile,
  discoverPlatformModels,
  fetchPlatformModelPresets,
  fetchPlatformModelProfiles,
  repricePlatformModelProfile,
  setPlatformDefaultModelProfile,
  testPlatformModelProfile,
  updatePlatformModelProfile,
} from "./platformModels";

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

describe("运营端模型池", () => {
  it("GET 列表与模板", async () => {
    const calls = stubFetch({ items: [] });
    await fetchPlatformModelProfiles();
    await fetchPlatformModelPresets();
    expect([calls[0]!.url, method(calls[0]!)]).toEqual(["/api/platform/model-profiles", "GET"]);
    expect([calls[1]!.url, method(calls[1]!)]).toEqual(["/api/platform/models/presets", "GET"]);
  });

  it("POST 创建不带 scope；PATCH 只带改动字段，价格 null 原样发出（清空）", async () => {
    const calls = stubFetch({ id: "p-1" });
    await createPlatformModelProfile({
      displayName: "平台千问",
      provider: "openai-chat-completions",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      model: "qwen-vl-max",
      apiKey: "sk-x",
      isMultimodal: true,
      timeoutMs: 90000,
    });
    await updatePlatformModelProfile("p/1", { inputPricePerMillion: null, enabled: false });
    expect([calls[0]!.url, method(calls[0]!)]).toEqual(["/api/platform/model-profiles", "POST"]);
    expect(body(calls[0]!)).not.toHaveProperty("scope");
    expect([calls[1]!.url, method(calls[1]!)]).toEqual(["/api/platform/model-profiles/p%2F1", "PATCH"]);
    expect(body(calls[1]!)).toEqual({ inputPricePerMillion: null, enabled: false });
  });

  it("DELETE 204 不报错；PUT default 与 POST test 不带 body", async () => {
    const calls = stubFetch(null, 204);
    await expect(deletePlatformModelProfile("p-1")).resolves.toBeUndefined();
    expect([calls[0]!.url, method(calls[0]!)]).toEqual(["/api/platform/model-profiles/p-1", "DELETE"]);

    const calls2 = stubFetch({ id: "p-1", ok: true, message: "ok" });
    await setPlatformDefaultModelProfile("p-1");
    await testPlatformModelProfile("p-1");
    expect([calls2[0]!.url, method(calls2[0]!), calls2[0]!.init.body]).toEqual([
      "/api/platform/model-profiles/p-1/default",
      "PUT",
      undefined,
    ]);
    expect([calls2[1]!.url, method(calls2[1]!), calls2[1]!.init.body]).toEqual([
      "/api/platform/model-profiles/p-1/test",
      "POST",
      undefined,
    ]);
  });

  it("拉取模型列表：表单 Key 走 body，已存 Key 只带 profileId", async () => {
    const calls = stubFetch({ listed: true, warningCode: null, items: [], usdToCnyRate: 7.2, catalogFetchedAt: null });
    await discoverPlatformModels({ provider: "openai-chat-completions", baseUrl: "https://a.example.com/v1", apiKey: "sk-x" });
    await discoverPlatformModels({ profileId: "p-1" });
    expect([calls[0]!.url, method(calls[0]!)]).toEqual(["/api/platform/models/discover", "POST"]);
    expect(body(calls[0]!).apiKey).toBe("sk-x");
    expect(body(calls[1]!)).toEqual({ profileId: "p-1" });
  });

  it("重算：演练与应用是同一端点，靠 apply 区分", async () => {
    const calls = stubFetch({ rowCount: 3, oldTotalCny: 1, newTotalCny: 2, applied: false, abortedReason: null });
    await repricePlatformModelProfile("p-1", { from: "2026-09-01", to: "2026-09-30", apply: false });
    await repricePlatformModelProfile("p-1", { from: "2026-09-01", to: "2026-09-30", apply: true });
    expect([calls[0]!.url, method(calls[0]!)]).toEqual(["/api/platform/model-profiles/p-1/reprice", "POST"]);
    expect(body(calls[0]!)).toEqual({ from: "2026-09-01", to: "2026-09-30", apply: false });
    expect(body(calls[1]!).apply).toBe(true);
  });

  it("query key 不含任何 Key 材料，且互不相同", () => {
    expect(qk.platformModelProfiles()).toEqual(["platform", "model-profiles"]);
    expect(qk.platformModelPresets()).toEqual(["platform", "model-presets"]);
    expect(JSON.stringify(qk.platformModelProfiles())).not.toMatch(/key/i);
  });
});
