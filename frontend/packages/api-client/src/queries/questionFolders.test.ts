/**
 * 题库文件夹写路径的请求形状（docs/rebuild/11 §4.1）。只测纯异步函数，不引入 React/DOM；
 * `fetch` 用 stub（照 `materials.test.ts` 的约定）。
 *
 * `useCreate/useUpdate/useDeleteQuestionFolder` 都只是 `useMutation({ ..., onSuccess: () =>
 * invalidateBank(queryClient) })`——三个 mutation 共用的失效行为（失效字面量前缀 `["bank"]`）已经
 * 在 `bank.test.ts` 用真 `QueryClient` + `vi.spyOn(client, "invalidateQueries")` 单独钉住；
 * 这几个 hook 本身除了把 `useQueryClient()` 的结果转给 `invalidateBank` 之外没有更多逻辑，
 * 照 `materials.ts`/`looseImages.ts` 的既有先例（`useCreateDocumentMaterial` 等）不再另起一套
 * 渲染 hook 的机器重复验证这层薄封装。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import {
  createQuestionFolder,
  deleteQuestionFolder,
  updateQuestionFolder,
  type QuestionFolder,
} from "./questionFolders";

interface FetchCall {
  url: string;
  init: RequestInit;
}

const FOLDER: QuestionFolder = { id: "f-1", name: "第一章", parentId: null, questionCount: 3 };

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

describe("题库文件夹", () => {
  it("createQuestionFolder：POST /question-folders，body 原样", async () => {
    const calls = stubFetch(FOLDER, 201);
    const created = await createQuestionFolder({ name: "第一章" });
    expect(created).toEqual(FOLDER);
    expect(calls[0]!.url).toBe("/api/question-folders");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ name: "第一章" });
  });

  it("updateQuestionFolder：只传 name 时，请求体里没有 parentId 这个键（缺省 = 不动）", async () => {
    const calls = stubFetch(FOLDER);
    await updateQuestionFolder("f-1", { name: "第二章" });
    expect(calls[0]!.url).toBe("/api/question-folders/f-1");
    expect(calls[0]!.init.method).toBe("PATCH");
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(body).toEqual({ name: "第二章" });
    expect("parentId" in body).toBe(false);
  });

  it("updateQuestionFolder：显式 parentId: null 原样进请求体（移到根）", async () => {
    const calls = stubFetch(FOLDER);
    await updateQuestionFolder("f-1", { parentId: null });
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(body).toEqual({ parentId: null });
    expect(Object.prototype.hasOwnProperty.call(body, "parentId")).toBe(true);
  });

  it("updateQuestionFolder：显式 parentId 指向另一个文件夹（移动）", async () => {
    const calls = stubFetch(FOLDER);
    await updateQuestionFolder("f-1", { parentId: "f-0" });
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(body).toEqual({ parentId: "f-0" });
  });

  it("deleteQuestionFolder：DELETE /question-folders/{id}（204）", async () => {
    const calls = stubFetch(null, 204);
    await expect(deleteQuestionFolder("f-1")).resolves.toBeUndefined();
    expect(calls[0]!.url).toBe("/api/question-folders/f-1");
    expect(calls[0]!.init.method).toBe("DELETE");
  });

  it("folderId 做 URL 编码", async () => {
    const calls = stubFetch(FOLDER);
    await updateQuestionFolder("f/1?x", { name: "x" });
    expect(calls[0]!.url).toBe("/api/question-folders/f%2F1%3Fx");
  });
});
