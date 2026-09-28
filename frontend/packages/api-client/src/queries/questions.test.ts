/**
 * 09c §7.9：`GET /questions/{id}`（题库就地编辑）。照 `bank.test.ts` 的写法：`fetch` 用 stub；`useQuestion` 的查询配置
 * （`questionQueryOptions`）挂到真 `QueryClient` 的 `QueryObserver` 上，断言 id 为 null 时不发请求——不引入 react-dom
 * （本包的约定，见 `useShellSession.react.test.tsx` 的说明）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { qk } from "./keys";
import { fetchQuestion, questionQueryOptions, type QuestionDetail } from "./questions";

interface FetchCall {
  url: string;
  init: RequestInit;
}

function stubFetch(responseBody: unknown) {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(responseBody), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("fetchQuestion", () => {
  it("GET /questions/{id}（id 编码），透传 signal，回执原样返回", async () => {
    const question = { id: "q 1", stem: "题干" } as unknown as QuestionDetail;
    const calls = stubFetch(question);
    const controller = new AbortController();
    await expect(fetchQuestion("q 1", controller.signal)).resolves.toEqual(question);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/questions/q%201");
    expect(calls[0]!.init.signal).toBe(controller.signal);
  });
});

describe("useQuestion 的查询配置", () => {
  it("id 为 null 时不发请求（enabled: false）；有 id 时 key 是 qk.question(id) 并发出请求", async () => {
    const calls = stubFetch({ id: "q-1" });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const idle = new QueryObserver(client, questionQueryOptions(null));
    const stopIdle = idle.subscribe(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toHaveLength(0);
    expect(idle.getCurrentResult().fetchStatus).toBe("idle");
    stopIdle();

    expect(questionQueryOptions("q-1").queryKey).toEqual(qk.question("q-1"));
    const active = new QueryObserver(client, questionQueryOptions("q-1"));
    const stopActive = active.subscribe(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls.map((call) => call.url)).toEqual(["/api/questions/q-1"]);
    stopActive();
    client.clear();
  });
});
