/**
 * 标签查询模块的请求形状（docs/plan/10 §3.6）。
 *
 * 只测两个**纯异步函数**——请求路径、方法、请求体/响应体的形状；不引入 React 或 DOM
 * （照 `queries/documents.ts` 文件头的约定，api-client 的查询模块测试脱离 TanStack Query 跑）。
 * `auth/session` 用假体替换，`fetch` 用 stub，不发任何真实网络请求。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import {
  acceptQuestionTagSuggestion,
  dismissQuestionTagSuggestion,
  fetchTags,
  putQuestionTags,
} from "./tags";

interface FetchCall {
  url: string;
  init: RequestInit;
}

function stubFetch(responseBody: unknown, status = 200) {
  const calls: FetchCall[] = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(responseBody), {
      status,
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("fetchTags", () => {
  it("GET /tags，返回 TagOut[]", async () => {
    const calls = stubFetch([{ id: "t-1", name: "自定义标签" }]);

    const tags = await fetchTags();

    expect(tags).toEqual([{ id: "t-1", name: "自定义标签" }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/tags");
    expect((calls[0]!.init.method ?? "GET").toUpperCase()).toBe("GET");
  });
});

describe("putQuestionTags", () => {
  it("PUT /questions/{id}/tags，body 是 { names }——按名字整体替换", async () => {
    const calls = stubFetch([{ id: "t-1", name: "函数" }]);

    const result = await putQuestionTags("q-1", ["函数", "单调性"]);

    expect(result).toEqual([{ id: "t-1", name: "函数" }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/questions/q-1/tags");
    expect(calls[0]!.init.method).toBe("PUT");
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ names: ["函数", "单调性"] });
  });

  it("空数组合法（= 清空本题标签）", async () => {
    const calls = stubFetch([]);

    await putQuestionTags("q-1", []);

    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ names: [] });
  });

  it("题目 id 做 URL 编码", async () => {
    const calls = stubFetch([]);

    await putQuestionTags("q/1", ["x"]);

    expect(calls[0]!.url).toBe("/api/questions/q%2F1/tags");
  });
});

describe("「AI 建议」标签（docs/rebuild/10d §四）", () => {
  it("acceptQuestionTagSuggestion：POST /questions/{id}/tag-suggestions/{sid}/accept，无请求体，回执是整题标签", async () => {
    const calls = stubFetch([
      { id: "t-1", name: "函数", source: "manual" },
      { id: "t-2", name: "不等式", source: "manual" },
    ]);

    const tags = await acceptQuestionTagSuggestion("q-1", "sg-1");

    expect(tags.map((tag) => tag.name)).toEqual(["函数", "不等式"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/questions/q-1/tag-suggestions/sg-1/accept");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.body).toBeUndefined();
  });

  it("dismissQuestionTagSuggestion：DELETE /questions/{id}/tag-suggestions/{sid}（204）", async () => {
    const calls: FetchCall[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        calls.push({ url, init });
        return new Response(null, { status: 204 });
      }),
    );

    await expect(dismissQuestionTagSuggestion("q-1", "sg-2")).resolves.toBeUndefined();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/questions/q-1/tag-suggestions/sg-2");
    expect(calls[0]!.init.method).toBe("DELETE");
  });

  it("两段 id 都做 URL 编码", async () => {
    const calls = stubFetch([]);

    await acceptQuestionTagSuggestion("q/1", "s?2");

    expect(calls[0]!.url).toBe("/api/questions/q%2F1/tag-suggestions/s%3F2/accept");
  });
});
