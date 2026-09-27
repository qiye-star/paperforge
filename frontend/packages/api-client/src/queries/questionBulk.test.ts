/**
 * 题库批量移动 / 删除的请求形状 + 失效行为（docs/rebuild/11 §4.1，R19）。只测纯异步函数 +
 * 独立的 `invalidateBankAndQuestions`，不引入 React/DOM；`fetch` 用 stub（照 `materials.test.ts`
 * 的约定），失效调用用真 `QueryClient` + `vi.spyOn`（照 `bank.test.ts` 的 `invalidateBank`）。
 *
 * `useMoveQuestions`/`useDeleteQuestions` 都只是 `useMutation({ ..., onSuccess: () =>
 * invalidateBankAndQuestions(queryClient) })`——这层 `useQueryClient()` 转发本身不再单独渲染
 * hook 去测（与 `materials.ts`/`looseImages.ts` 的既有覆盖水平一致），但组合失效函数本身导出、
 * 独立单测，钉死它确实同时失效了 `["bank"]` 与 `qk.questions()`（删掉其中任一行都应该让这里
 * 的用例变红——已用故障注入验证过，见任务报告）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import {
  batchDeleteQuestions,
  invalidateAfterDeleteQuestions,
  invalidateBankAndQuestions,
  moveQuestionsToFolder,
  type BatchDeleteResult,
  type MoveQuestionsResult,
} from "./questionBulk";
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

describe("moveQuestionsToFolder", () => {
  it("POST /questions/batch-move，folderId 指向真实文件夹时原样进请求体", async () => {
    const result: MoveQuestionsResult = { moved: 3, folderId: "f-1" };
    const calls = stubFetch(result);
    const saved = await moveQuestionsToFolder({ ids: ["q-1", "q-2"], folderId: "f-1" });
    expect(saved).toEqual(result);
    expect(calls[0]!.url).toBe("/api/questions/batch-move");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ ids: ["q-1", "q-2"], folderId: "f-1" });
  });

  it("folderId: null（移到未分类）原样进请求体，不是被省略", async () => {
    const result: MoveQuestionsResult = { moved: 2, folderId: null };
    const calls = stubFetch(result);
    await moveQuestionsToFolder({ ids: ["q-1", "q-2"], folderId: null });
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(body).toEqual({ ids: ["q-1", "q-2"], folderId: null });
    expect(Object.prototype.hasOwnProperty.call(body, "folderId")).toBe(true);
  });
});

describe("batchDeleteQuestions", () => {
  it("POST /questions/batch-delete，body 原样，回执是 BatchDeleteResult", async () => {
    const result: BatchDeleteResult = { deleted: 5, fileCleanupFailures: 0 };
    const calls = stubFetch(result);
    const saved = await batchDeleteQuestions({ ids: ["q-1", "q-2", "q-3"] });
    expect(saved).toEqual(result);
    expect(calls[0]!.url).toBe("/api/questions/batch-delete");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ ids: ["q-1", "q-2", "q-3"] });
  });
});

describe("invalidateBankAndQuestions", () => {
  it("同时失效 [\"bank\"] 与 qk.questions()（useMoveQuestions/useDeleteQuestions 共用的失效目标）", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateBankAndQuestions(client);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenNthCalledWith(1, { queryKey: ["bank"] });
    expect(spy).toHaveBeenNthCalledWith(2, { queryKey: qk.questions() });
  });
});

describe("invalidateAfterDeleteQuestions", () => {
  it("useDeleteQuestions 专属：在 invalidateBankAndQuestions 之外，再失效 qk.documents()（final-review-C M3——合并组跨文档，" +
    "批量删除会让 30s staleTime 内已取到的审核组合还显示已删的题）", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateAfterDeleteQuestions(client);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy).toHaveBeenNthCalledWith(1, { queryKey: ["bank"] });
    expect(spy).toHaveBeenNthCalledWith(2, { queryKey: qk.questions() });
    expect(spy).toHaveBeenNthCalledWith(3, { queryKey: qk.documents() });
  });
});
