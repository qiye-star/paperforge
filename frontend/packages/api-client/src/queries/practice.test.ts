/**
 * 自主练习查询层的请求形状 + 失效行为（docs/rebuild/13 Task 9）。只测纯异步函数 + 独立的
 * `invalidateAfterSubmitPractice`（它复用 `mistakes.ts::invalidateMistakes`，见 R15），不引入
 * React/DOM；`fetch` 用 stub，失效调用用真 `QueryClient` + `vi.spyOn`（照 `papers.test.ts` 的约定）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import {
  createPracticeSession,
  fetchMyPractice,
  fetchPracticeOptions,
  fetchPracticeSession,
  invalidateAfterSubmitPractice,
  submitPractice,
  type PracticeOptions,
  type PracticeSession,
  type PracticeSummary,
} from "./practice";
import { qk } from "./keys";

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

const PRACTICE_OPTIONS: PracticeOptions = {
  tags: [{ name: "一元二次方程", count: 12 }],
  subjects: ["数学"],
  stages: ["middle"],
  mistakeCount: 4,
};

const PRACTICE_SUMMARY: PracticeSummary = {
  id: "ps-1",
  mode: "by_tag",
  status: "in_progress",
  startedAt: "2026-01-01T00:00:00Z",
  finishedAt: null,
  score: null,
  questionCount: 10,
};

const PRACTICE_SESSION: PracticeSession = {
  id: "ps-1",
  mode: "by_tag",
  assignmentId: null,
  status: "in_progress",
  startedAt: "2026-01-01T00:00:00Z",
  finishedAt: null,
  questions: [],
  results: null,
  answers: null,
  retrySubmissionId: null,
};

describe("fetchPracticeOptions", () => {
  it("GET /student/practice/options", async () => {
    const calls = stubFetch(PRACTICE_OPTIONS);
    await expect(fetchPracticeOptions()).resolves.toEqual(PRACTICE_OPTIONS);
    expect(calls[0]!.url).toBe("/api/student/practice/options");
  });
});

describe("fetchMyPractice", () => {
  it("GET /student/practice", async () => {
    const calls = stubFetch([PRACTICE_SUMMARY]);
    await expect(fetchMyPractice()).resolves.toEqual([PRACTICE_SUMMARY]);
    expect(calls[0]!.url).toBe("/api/student/practice");
  });
});

describe("createPracticeSession", () => {
  it("POST /student/practice，body 原样", async () => {
    const calls = stubFetch(PRACTICE_SESSION, 201);
    const body = { mode: "by_tag" as const, tags: ["一元二次方程"], count: 10 };
    const created = await createPracticeSession(body);
    expect(created).toEqual(PRACTICE_SESSION);
    expect(calls[0]!.url).toBe("/api/student/practice");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(body);
  });
});

describe("fetchPracticeSession", () => {
  it("GET /student/practice/{id}", async () => {
    const calls = stubFetch(PRACTICE_SESSION);
    await expect(fetchPracticeSession("ps-1")).resolves.toEqual(PRACTICE_SESSION);
    expect(calls[0]!.url).toBe("/api/student/practice/ps-1");
  });
});

describe("submitPractice", () => {
  it("POST /student/practice/{id}/submit，body 原样（第一轮，不带 selfJudgedCorrect）", async () => {
    const result = { score: 8, items: [] };
    const calls = stubFetch(result);
    const body = { answers: [{ questionId: "q-1", choiceKeys: ["B"] }] };
    const saved = await submitPractice("ps-1", body);
    expect(saved).toEqual(result);
    expect(calls[0]!.url).toBe("/api/student/practice/ps-1/submit");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(body);
  });

  it("第二轮可以带 selfJudgedCorrect（填空自判）", async () => {
    const calls = stubFetch({ score: null, items: [] });
    const body = { answers: [{ questionId: "q-2", text: "42", selfJudgedCorrect: true }] };
    await submitPractice("ps-1", body);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(body);
  });
});

describe("invalidateAfterSubmitPractice", () => {
  it("失效 practiceSession(id) + myPractice() + 错题本前缀（R15）", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateAfterSubmitPractice(client, "ps-1");
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy).toHaveBeenNthCalledWith(1, { queryKey: qk.practiceSession("ps-1") });
    expect(spy).toHaveBeenNthCalledWith(2, { queryKey: qk.myPractice() });
    expect(spy).toHaveBeenNthCalledWith(3, { queryKey: ["student", "mistakes"] });
  });
});
