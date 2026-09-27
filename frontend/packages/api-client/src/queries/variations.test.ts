/**
 * 变式生成查询层的请求形状（docs/rebuild/11 §4.1/§4.3）。只测纯异步函数，不引入 React/DOM
 * （照 `tags.test.ts`/`questionMerge.test.ts` 的约定——`packages/api-client` 没有
 * `react-dom`/`@testing-library/react` 这类渲染测试依赖，见 `task-11a-report.md` 的取舍）。
 *
 * `useAcceptVariationCandidates` 的 `onSuccess` 就是 `() => invalidateBankAndQuestions(queryClient)`
 * ——没有比 `questionBulk.ts` 自己的失效逻辑更多的行为，因此这里不重新渲染 hook 去测同一件事：
 * `invalidateBankAndQuestions` 本身「失效 `["bank"]` 与 `qk.questions()`」已经在
 * `questionBulk.test.ts` 里用真 `QueryClient` + `vi.spyOn` 钉住；下面的
 * `useAcceptVariationCandidates 的失效` 用例只是从本模块的角度再确认一遍它导入、调用的正是
 * 那同一个函数（而不是自己重新拼一份失效逻辑）——照 Task 11a 报告里"hook 只做转发就不单独
 * 渲染测"的先例。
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
import { invalidateBankAndQuestions } from "./questionBulk";
import {
  acceptVariationCandidates,
  discardVariationRun,
  fetchVariationRun,
  fetchVariationRunByKey,
  generateVariations,
  type GenerateVariationsRequest,
  type VariationAcceptOut,
  type VariationRunOut,
} from "./variations";

interface FetchCall {
  url: string;
  init: RequestInit;
}

function problem(status: number, code: string, extra: Record<string, unknown> = {}, retryable = false) {
  return { type: "about:blank", title: code, status, code, detail: "出错了", extra, retryable };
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

const WORKFLOW: VariationRunOut["workflow"] = {
  generator: null,
  generatorProfileId: null,
  reviewer: null,
  reviewerProfileId: null,
  rejectedCandidateCount: 0,
  rejectedReasons: [],
  passed: 0,
  revised: 0,
  rulesPassed: 0,
  diagrams: 0,
  stageHistory: [],
  acceptedCandidateIds: [],
};

function makeRun(overrides: Partial<VariationRunOut> = {}): VariationRunOut {
  return {
    runId: "run-1",
    status: "generating",
    cached: false,
    qualityMode: "reviewed",
    diagramMode: "auto",
    difficulty: "similar",
    requestedCount: 3,
    sourceQuestionId: "q-1",
    error: null,
    errorCode: null,
    createdAt: "2026-09-27T00:00:00Z",
    updatedAt: "2026-09-27T00:00:00Z",
    completedAt: null,
    workflow: WORKFLOW,
    candidates: [],
    ...overrides,
  };
}

const REQUEST: GenerateVariationsRequest = {
  count: 3,
  difficulty: "similar",
  focus: "",
  instructions: "",
  qualityMode: "reviewed",
  diagramMode: "auto",
  idempotencyKey: "11111111-1111-1111-1111-111111111111",
};

describe("generateVariations", () => {
  it("POST /questions/{id}/variations，请求体原样进 body，201 时 cached 读响应体（false）", async () => {
    const run = makeRun({ cached: false });
    const calls = stubFetch({ body: run, status: 201 });

    const result = await generateVariations("q-1", REQUEST);

    expect(result).toEqual({ run, cached: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/questions/q-1/variations");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(REQUEST);
  });

  it("同一幂等键命中缓存时后端回 200，cached 读响应体（true）——200/201 都算成功", async () => {
    const run = makeRun({ cached: true, status: "awaiting_teacher" });
    const calls = stubFetch({ body: run, status: 200 });

    const result = await generateVariations("q-1", REQUEST);

    expect(result).toEqual({ run, cached: true });
    expect(calls).toHaveLength(1);
  });

  it("不设 idempotent: true——409 idempotency_conflict 直接抛出，不自动重试；extra 带 runId/status", async () => {
    const calls = stubFetch({
      body: problem(409, "idempotency_conflict", { runId: "run-1", status: "generating" }),
      status: 409,
    });

    const failure = await generateVariations("q-1", REQUEST).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).code).toBe("idempotency_conflict");
    expect((failure as ApiError).status).toBe(409);
    expect((failure as ApiError).extra).toEqual({ runId: "run-1", status: "generating" });
    expect(calls).toHaveLength(1);
  });

  it("不设 idempotent: true——5xx（即使后端标了 retryable）也只调用一次 fetch，不自动重试", async () => {
    const calls = stubFetch({ body: problem(503, "service_unavailable", {}, true), status: 503 });

    const failure = await generateVariations("q-1", REQUEST).catch((error: unknown) => error);

    expect((failure as ApiError).status).toBe(503);
    expect(calls).toHaveLength(1);
  });

  it("题目 id 做 URL 编码", async () => {
    stubFetch({ body: makeRun() });
    const calls = stubFetch({ body: makeRun() });
    await generateVariations("q/1", REQUEST);
    expect(calls[0]!.url).toBe("/api/questions/q%2F1/variations");
  });
});

describe("fetchVariationRun", () => {
  it("GET /variation-runs/{runId}，返回 VariationRunOut", async () => {
    const run = makeRun({ status: "complete" });
    const calls = stubFetch({ body: run });

    const result = await fetchVariationRun("run-1");

    expect(result).toEqual(run);
    expect(calls[0]!.url).toBe("/api/variation-runs/run-1");
    expect((calls[0]!.init.method ?? "GET").toUpperCase()).toBe("GET");
  });

  it("runId 做 URL 编码", async () => {
    const calls = stubFetch({ body: makeRun() });
    await fetchVariationRun("run/1?x");
    expect(calls[0]!.url).toBe("/api/variation-runs/run%2F1%3Fx");
  });
});

describe("fetchVariationRunByKey", () => {
  it("GET /variation-runs/by-key/{key}，命中时返回 VariationRunOut", async () => {
    const run = makeRun({ status: "awaiting_teacher" });
    const calls = stubFetch({ body: run });

    const result = await fetchVariationRunByKey("11111111-1111-1111-1111-111111111111");

    expect(result).toEqual(run);
    expect(calls[0]!.url).toBe("/api/variation-runs/by-key/11111111-1111-1111-1111-111111111111");
  });

  it("404 → null，不抛出", async () => {
    stubFetch({ body: problem(404, "not_found"), status: 404 });

    const result = await fetchVariationRunByKey("missing-key");

    expect(result).toBeNull();
  });

  it("其余错误（如 403）照抛，不当作 404 吞掉", async () => {
    stubFetch({ body: problem(403, "forbidden"), status: 403 });

    const failure = await fetchVariationRunByKey("some-key").catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).code).toBe("forbidden");
    expect((failure as ApiError).status).toBe(403);
  });

  it("幂等键做 URL 编码", async () => {
    const calls = stubFetch({ body: makeRun() });
    await fetchVariationRunByKey("key/with?special&chars");
    expect(calls[0]!.url).toBe("/api/variation-runs/by-key/key%2Fwith%3Fspecial%26chars");
  });

  describe("options（final-review 残留轮 item 4：关闭前确认按键查一次要收紧成有界的一次尝试）", () => {
    it("默认（不传 options）：GET 幂等，503 retryable 会按 http.ts 的默认策略重试到 5 次——对照组，证明下面 maxAttempts: 1 确实改变了行为", async () => {
      vi.useFakeTimers();
      const calls = stubFetch({ body: problem(503, "service_unavailable", {}, true), status: 503 });

      const failurePromise = fetchVariationRunByKey("key-1").catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      const failure = await failurePromise;

      expect(calls).toHaveLength(5);
      expect(failure).toBeInstanceOf(ApiError);
    });

    it("传 maxAttempts: 1：503 retryable 也只调用一次 fetch，不重试", async () => {
      const calls = stubFetch({ body: problem(503, "service_unavailable", {}, true), status: 503 });

      const failure = await fetchVariationRunByKey("key-1", { maxAttempts: 1 }).catch((error: unknown) => error);

      expect(calls).toHaveLength(1);
      expect(failure).toBeInstanceOf(ApiError);
      expect((failure as ApiError).status).toBe(503);
    });

    it("传 signal：真的转发给底层 fetch 请求（不是只在调用方那侧空转）——abort 后请求直接失败（AbortError），不进入 http.ts 的重试分支", async () => {
      const controller = new AbortController();
      // 只认转发过去的 `init.signal`，不认测试里自己那个 `controller` 变量——这样才能证明
      // `fetchVariationRunByKey` 确实把 `signal` 转给了 `apiFetchJson`/底层 `fetch`，而不是
      // 调用方传了也没用。
      const fetchSpy = vi.fn(
        (_url: string, init: RequestInit = {}) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          }),
      );
      vi.stubGlobal("fetch", fetchSpy);

      const failurePromise = fetchVariationRunByKey("key-1", { signal: controller.signal, maxAttempts: 1 }).catch(
        (error: unknown) => error,
      );
      controller.abort();
      const failure = await failurePromise;

      expect(failure).toBeInstanceOf(DOMException);
      expect((failure as DOMException).name).toBe("AbortError");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });
});

describe("acceptVariationCandidates", () => {
  it("POST /variation-runs/{runId}/accept，body 是 { candidateIds }，回执是 VariationAcceptOut", async () => {
    const result: VariationAcceptOut = { runId: "run-1", accepted: 2, questions: [] };
    const calls = stubFetch({ body: result });

    const saved = await acceptVariationCandidates("run-1", ["c-1", "c-2"]);

    expect(saved).toEqual(result);
    expect(calls[0]!.url).toBe("/api/variation-runs/run-1/accept");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ candidateIds: ["c-1", "c-2"] });
  });
});

describe("discardVariationRun", () => {
  it("POST /variation-runs/{runId}/discard，无请求体，回执是 VariationRunOut", async () => {
    const run = makeRun({ status: "cancelled" });
    const calls = stubFetch({ body: run });

    const saved = await discardVariationRun("run-1");

    expect(saved).toEqual(run);
    expect(calls[0]!.url).toBe("/api/variation-runs/run-1/discard");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.body).toBeUndefined();
  });
});

describe("useAcceptVariationCandidates 的失效", () => {
  it("onSuccess 调用的 invalidateBankAndQuestions 确实失效 [\"bank\"] 与 qk.questions()（与 questionBulk.test.ts 同一份函数，同一份保证）", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateBankAndQuestions(client);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenNthCalledWith(1, { queryKey: ["bank"] });
    expect(spy).toHaveBeenNthCalledWith(2, { queryKey: qk.questions() });
  });
});
