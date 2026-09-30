/**
 * 校本题库查询模块的请求形状：路径、方法、请求体、查询参数、失效前缀。
 * 照 `platformBilling.test.ts`：只测纯异步函数，`auth/session` 用假体，`fetch` 打桩。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { qk } from "./keys";
import {
  fetchSchoolContributions,
  fetchSchoolQuestion,
  fetchSchoolQuestions,
  takedownSchoolQuestions,
} from "./schoolBank";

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
      return new Response(JSON.stringify(responseBody), { status, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("schoolBank 请求形状", () => {
  it("fetchSchoolQuestions：GET，只带有值的筛选", async () => {
    const calls = stubFetch({ items: [], pagination: { page: 1, pageSize: 20, total: 0, pageCount: 0 } });
    await fetchSchoolQuestions({ page: 2, pageSize: 20, teacherId: "u-1", q: "二次函数", subject: "", stage: undefined });
    expect(calls[0]?.url).toBe("/api/school/questions?page=2&pageSize=20&teacherId=u-1&q=%E4%BA%8C%E6%AC%A1%E5%87%BD%E6%95%B0");
    expect(calls[0]?.init.method ?? "GET").toBe("GET");
    await fetchSchoolQuestions();
    expect(calls[1]?.url).toBe("/api/school/questions");
  });

  it("fetchSchoolQuestion：路径里的 id 被转义", async () => {
    const calls = stubFetch({ id: "q/1" });
    await fetchSchoolQuestion("q/1");
    expect(calls[0]?.url).toBe("/api/school/questions/q%2F1");
  });

  it("takedownSchoolQuestions：POST + JSON 体（不是 DELETE），reason 可省", async () => {
    const calls = stubFetch({ questionIds: ["q-1", "q-2"], takenDown: 2 });
    await takedownSchoolQuestions({ questionIds: ["q-1", "q-2"], reason: "题干有误" });
    expect(calls[0]?.url).toBe("/api/school/questions/takedown");
    expect(calls[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ questionIds: ["q-1", "q-2"], reason: "题干有误" });
    await takedownSchoolQuestions({ questionIds: ["q-3"] });
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ questionIds: ["q-3"] });
  });

  it("fetchSchoolContributions：GET /school/contributions", async () => {
    const calls = stubFetch({ items: [] });
    await fetchSchoolContributions();
    expect(calls[0]?.url).toBe("/api/school/contributions");
  });

  it("qk：列表 / 详情 / 贡献量都在 schoolBank 前缀之下（下架后一起失效）", () => {
    const prefix = qk.schoolBank();
    for (const key of [qk.schoolQuestions({ page: 1 }), qk.schoolQuestion("q-1"), qk.schoolContributions()]) {
      expect(key.slice(0, prefix.length)).toEqual([...prefix]);
    }
  });
});
