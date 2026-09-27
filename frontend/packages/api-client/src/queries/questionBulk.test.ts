/**
 * 题库批量移动 / 删除的请求形状（docs/rebuild/11 §4.1，R19）。只测纯异步函数，不引入 React/DOM；
 * `fetch` 用 stub（照 `materials.test.ts` 的约定）。
 *
 * `useMoveQuestions`/`useDeleteQuestions` 都只是 `useMutation({ ..., onSuccess: () =>
 * invalidateBankAndQuestions(queryClient) })`；`invalidateBank` 本身已在 `bank.test.ts` 钉住，
 * 这里只需确认组合失效同时覆盖 `["bank"]` 与 `qk.questions()`——用真 `QueryClient` +
 * `vi.spyOn(client, "invalidateQueries")` 直接调用两个 mutationFn 之外的失效逻辑不需要渲染 hook：
 * 两个失效目标都是字面量/`qk` 前缀，行为已经由 `invalidateBank`（单测）与 `qk.questions()`
 * 的既有测试（`questionMerge.test.ts`）覆盖，故此处按 `materials.ts` 先例只测请求形状。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import {
  batchDeleteQuestions,
  moveQuestionsToFolder,
  type BatchDeleteResult,
  type MoveQuestionsResult,
} from "./questionBulk";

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
