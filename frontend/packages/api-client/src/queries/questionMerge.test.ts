/**
 * 同一道题合并显示写路径的请求形状（docs/rebuild/10f §4.5）+ 失效行为（docs/rebuild/11 追加
 * `["bank"]`）。只测纯异步函数 + 独立的 `invalidateQuestionMergeCaches`，不引入 React/DOM；
 * `fetch` 用 stub，失效调用用真 `QueryClient` + `vi.spyOn`（照 `bank.test.ts` 的 `invalidateBank`）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { ApiError } from "../errors";
import { qk } from "./keys";
import {
  invalidateQuestionMergeCaches,
  optOutQuestionMerge,
  setQuestionMergeMain,
  type QuestionOut,
} from "./questionMerge";

interface FetchCall {
  url: string;
  init: RequestInit;
}

const SOURCE = {
  questionId: "q-11",
  documentId: "doc-1",
  documentName: "2021答案.pdf",
  sectionLabel: "数学部分",
  number: "11",
  uploadedAt: "2026-09-27T02:49:00Z",
  sourceRemoved: false,
  origin: "original" as const,
  generatedFrom: null,
  hasAnswer: true,
};

const QUESTION: QuestionOut = {
  id: "q-11",
  documentId: "doc-1",
  sectionId: "s-1",
  folderId: null,
  visibility: "private",
  number: "11",
  type: "single",
  stem: "题干",
  options: null,
  answer: "A",
  answerStatus: "present",
  analysis: "",
  score: 5,
  pageNumber: 3,
  bbox: null,
  status: "approved",
  needsHumanReview: false,
  confidence: 0.9,
  tags: [],
  sources: [SOURCE],
  merge: null,
  mergeOptOut: true,
};

function problem(status: number, code: string, retryable = false) {
  return { type: "about:blank", title: code, status, code, detail: "出错了", extra: {}, retryable };
}

function stubFetch(...replies: Array<{ body: unknown; status?: number }>) {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const reply = replies[Math.min(calls.length, replies.length - 1)]!;
      calls.push({ url, init });
      return new Response(JSON.stringify(reply.body), {
        status: reply.status ?? 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("同一道题合并显示", () => {
  it("optOutQuestionMerge：POST /questions/{id}/merge/opt-out，没有请求体，回执是 QuestionOut", async () => {
    const calls = stubFetch({ body: QUESTION });
    const saved = await optOutQuestionMerge("q-11");
    expect(saved.mergeOptOut).toBe(true);
    expect(saved.sources).toEqual([SOURCE]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/questions/q-11/merge/opt-out");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.body).toBeUndefined();
  });

  it("setQuestionMergeMain：POST /questions/{id}/merge/main，没有请求体", async () => {
    const merged: QuestionOut = {
      ...QUESTION,
      mergeOptOut: false,
      merge: { groupId: "g-1", mainQuestionId: "q-11", isMain: true, pinned: true, answersDisagree: false },
    };
    const calls = stubFetch({ body: merged });
    const saved = await setQuestionMergeMain("q-11");
    expect(saved.merge?.isMain).toBe(true);
    expect(calls[0]!.url).toBe("/api/questions/q-11/merge/main");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.body).toBeUndefined();
  });

  it("题目 id 做 URL 编码", async () => {
    const calls = stubFetch({ body: QUESTION });
    await optOutQuestionMerge("q/1?x");
    await setQuestionMergeMain("q/1?x");
    expect(calls.map((call) => call.url)).toEqual([
      "/api/questions/q%2F1%3Fx/merge/opt-out",
      "/api/questions/q%2F1%3Fx/merge/main",
    ]);
  });

  it("setQuestionMergeMain：不在合并组里是 409 conflict——业务代码按 code 分支，POST 不自动重试", async () => {
    const calls = stubFetch({ body: problem(409, "conflict"), status: 409 });
    const failure = await setQuestionMergeMain("q-11").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).code).toBe("conflict");
    expect((failure as ApiError).status).toBe(409);
    expect(calls).toHaveLength(1);
  });

  it("optOutQuestionMerge 声明了幂等：可重试的失败（503）自动重发，第二次成功即返回", async () => {
    vi.useFakeTimers();
    const calls = stubFetch({ body: problem(503, "service_unavailable", true), status: 503 }, { body: QUESTION });
    const promise = optOutQuestionMerge("q-11");
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toMatchObject({ id: "q-11", mergeOptOut: true });
    expect(calls).toHaveLength(2);
  });

  it("setQuestionMergeMain 不声明幂等：503 直接抛出，不重发", async () => {
    const calls = stubFetch({ body: problem(503, "service_unavailable", true), status: 503 });
    const failure = await setQuestionMergeMain("q-11").catch((error: unknown) => error);
    expect((failure as ApiError).status).toBe(503);
    expect(calls).toHaveLength(1);
  });

  it("qk.questions() 是 qk.question(id) 的前缀（失效它就连同各题详情一起失效）", () => {
    expect(qk.question("q-11").slice(0, qk.questions().length)).toEqual([...qk.questions()]);
  });
});

describe("invalidateQuestionMergeCaches", () => {
  it("同时失效 qk.documents()、qk.questions() 与 [\"bank\"]（useOptOutQuestionMerge/useSetQuestionMergeMain 共用）", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateQuestionMergeCaches(client);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy).toHaveBeenNthCalledWith(1, { queryKey: qk.documents() });
    expect(spy).toHaveBeenNthCalledWith(2, { queryKey: qk.questions() });
    expect(spy).toHaveBeenNthCalledWith(3, { queryKey: ["bank"] });
  });
});
