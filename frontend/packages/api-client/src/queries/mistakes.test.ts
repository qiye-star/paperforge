/**
 * 错题本查询层的请求形状 + 失效行为（docs/rebuild/13 Task 9）。只测纯异步函数 + 独立的
 * `invalidateMistakes`，不引入 React/DOM；`fetch` 用 stub，失效调用用真 `QueryClient` +
 * `vi.spyOn`（照 `papers.test.ts` 的约定）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { fetchMyMistakes, invalidateMistakes, markMistakeMastered, removeMyMistake, type Mistake } from "./mistakes";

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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const MISTAKE: Mistake = {
  questionId: "q-1",
  question: {
    number: "1",
    type: "single",
    stem: "1+1=？",
    options: [],
    assets: [],
    material: null,
    answer: "B",
    analysis: "根据加法运算。",
  },
  wrongCount: 2,
  firstWrongAt: "2026-01-01T00:00:00Z",
  lastWrongAt: "2026-01-02T00:00:00Z",
  masteredAt: null,
  source: "assignment",
  practicable: true,
};

describe("fetchMyMistakes", () => {
  it("GET /student/mistakes，includeMastered 缺省为 false", async () => {
    const calls = stubFetch([MISTAKE]);
    await expect(fetchMyMistakes()).resolves.toEqual([MISTAKE]);
    expect(calls[0]!.url).toBe("/api/student/mistakes?includeMastered=false");
  });

  it("includeMastered 显式传 true", async () => {
    const calls = stubFetch([MISTAKE]);
    await fetchMyMistakes(true);
    expect(calls[0]!.url).toBe("/api/student/mistakes?includeMastered=true");
  });
});

describe("removeMyMistake", () => {
  it("DELETE /student/mistakes/{questionId}（204）", async () => {
    const calls = stubFetch(null, 204);
    await expect(removeMyMistake("q-1")).resolves.toBeUndefined();
    expect(calls[0]!.url).toBe("/api/student/mistakes/q-1");
    expect(calls[0]!.init.method).toBe("DELETE");
  });
});

describe("markMistakeMastered", () => {
  it("POST /student/mistakes/{questionId}/mastered", async () => {
    const mastered: Mistake = { ...MISTAKE, masteredAt: "2026-01-03T00:00:00Z" };
    const calls = stubFetch(mastered);
    await expect(markMistakeMastered("q-1")).resolves.toEqual(mastered);
    expect(calls[0]!.url).toBe("/api/student/mistakes/q-1/mastered");
    expect(calls[0]!.init.method).toBe("POST");
  });
});

describe("invalidateMistakes", () => {
  it("失效字面量前缀 [\"student\", \"mistakes\"]（一次覆盖 includeMastered 两种缓存）", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateMistakes(client);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenNthCalledWith(1, { queryKey: ["student", "mistakes"] });
  });
});
