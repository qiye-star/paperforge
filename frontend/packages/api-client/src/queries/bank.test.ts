/**
 * 题库总览查询层的请求形状（docs/rebuild/11 §4.1）。只测纯异步函数 + 独立的 `invalidateBank`，
 * 不引入 React/DOM；`fetch` 用 stub，失效调用用真 `QueryClient` + `vi.spyOn`（照 `tags.test.ts` 的约定）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import {
  fetchApprovedQuestions,
  fetchBankOverview,
  invalidateBank,
  updateTeacherProfile,
  type BankFilters,
  type BankOverview,
  type BankQuestion,
} from "./bank";

interface FetchCall {
  url: string;
  init: RequestInit;
}

const OVERVIEW: BankOverview = {
  facets: { grades: [], regions: [], textbooks: [] },
  folders: [],
  items: [],
  pagination: { page: 1, pageSize: 30, pageCount: 0, total: 0 },
  profile: { region: "全国", textbook: "人教版", grades: [] },
  sources: [],
  stats: { approved: 0, papers: 0, total: 0, withAssets: 0 },
  tags: [],
};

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

describe("fetchBankOverview", () => {
  it("查询串按 key 排序拼出全部非空筛选，跳过 undefined/null/''", async () => {
    const calls = stubFetch(OVERVIEW);
    const filters: BankFilters = {
      q: "一元二次",
      type: undefined,
      tag: null,
      documentId: "",
      subject: "数学",
      grade: "高一",
      page: 2,
      pageSize: 30,
    };
    await fetchBankOverview(filters);
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url, "http://x");
    expect(url.pathname).toBe("/api/bank/overview");
    expect(Object.fromEntries(url.searchParams.entries())).toEqual({
      q: "一元二次",
      subject: "数学",
      grade: "高一",
      page: "2",
      pageSize: "30",
    });
  });

  it("没有任何筛选时不带问号", async () => {
    const calls = stubFetch(OVERVIEW);
    await fetchBankOverview({});
    expect(calls[0]!.url).toBe("/api/bank/overview");
  });

  it("signal 透传给 fetch（防抖取消能落到 AbortController 上）", async () => {
    const calls = stubFetch(OVERVIEW);
    const controller = new AbortController();
    await fetchBankOverview({}, controller.signal);
    expect(calls[0]!.init.signal).toBe(controller.signal);
  });

  it("回执原样返回 BankOverviewOut", async () => {
    stubFetch(OVERVIEW);
    await expect(fetchBankOverview({})).resolves.toEqual(OVERVIEW);
  });
});

describe("fetchApprovedQuestions", () => {
  const QUESTION = { id: "q-1" } as unknown as BankQuestion;

  it("不给 ids：GET /questions/approved，没有查询串", async () => {
    const calls = stubFetch([QUESTION]);
    await fetchApprovedQuestions();
    expect(calls[0]!.url).toBe("/api/questions/approved");
  });

  it("空数组同样不带查询串", async () => {
    const calls = stubFetch([QUESTION]);
    await fetchApprovedQuestions([]);
    expect(calls[0]!.url).toBe("/api/questions/approved");
  });

  it("给了 ids：每个 id 各自一个 ids= 参数，保持顺序", async () => {
    const calls = stubFetch([QUESTION]);
    await fetchApprovedQuestions(["q-1", "q-2", "q-3"]);
    const url = new URL(calls[0]!.url, "http://x");
    expect(url.searchParams.getAll("ids")).toEqual(["q-1", "q-2", "q-3"]);
  });

  it("250 个 id → 3 次请求（100/100/50），结果按首次出现顺序合并去重（R18）", async () => {
    const calls: FetchCall[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        calls.push({ url, init });
        const requestedIds = new URL(url, "http://x").searchParams.getAll("ids");
        const questions = requestedIds.map((id) => ({ id }) as unknown as BankQuestion);
        // 模拟第 3 批里有一道题被服务端换成了主版本（R22），恰好与第 1 批的 q-1 撞了同一张卡片——
        // 去重必须把这张多出来的重复卡片丢掉，且不能打乱 q-1 已经确定的（首次出现的）位置。
        if (requestedIds[0] === "q-201") questions.push({ id: "q-1" } as unknown as BankQuestion);
        return new Response(JSON.stringify(questions), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const ids = Array.from({ length: 250 }, (_, index) => `q-${index + 1}`);
    const result = await fetchApprovedQuestions(ids);

    expect(calls).toHaveLength(3);
    expect(calls.map((call) => new URL(call.url, "http://x").searchParams.getAll("ids").length)).toEqual([
      100, 100, 50,
    ]);
    expect(result).toHaveLength(250);
    expect(result.map((question) => question.id)).toEqual(ids);
  });
});

describe("updateTeacherProfile", () => {
  it("PUT /bank/profile，body 原样，回执是 BankProfileOut", async () => {
    const profile = { region: "浙江", textbook: "浙教版", grades: ["高一", "高二"] };
    const calls = stubFetch(profile);
    const saved = await updateTeacherProfile(profile);
    expect(saved).toEqual(profile);
    expect(calls[0]!.url).toBe("/api/bank/profile");
    expect(calls[0]!.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(profile);
  });
});

describe("invalidateBank", () => {
  it("失效字面量前缀 [\"bank\"]（qk.bankOverview(filters) 的公共前缀）", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateBank(client);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ queryKey: ["bank"] });
  });
});
