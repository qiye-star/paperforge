/**
 * 卷库文件夹写路径的请求形状 + 失效行为（docs/rebuild/12 Task 9）。只测纯异步函数，不引入
 * React/DOM；`fetch` 用 stub（照 `questionFolders.test.ts` 的约定），`invalidatePaperLibrary`
 * 用真 `QueryClient` + `vi.spyOn` 独立单测。
 *
 * `useCreate/useUpdate/useDeletePaperFolder` 本身只是 `useMutation({ ..., onSuccess: () =>
 * invalidatePaperLibrary(queryClient) })`，不再另起一套渲染 hook 的机器重复验证（照
 * `questionFolders.ts` 的既有先例）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import {
  createPaperFolder,
  deletePaperFolder,
  invalidatePaperLibrary,
  updatePaperFolder,
  type PaperFolder,
} from "./paperFolders";
import { qk } from "./keys";

interface FetchCall {
  url: string;
  init: RequestInit;
}

const FOLDER: PaperFolder = { id: "f-1", name: "初三", parentId: null, paperCount: 3 };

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

describe("卷库文件夹", () => {
  it("createPaperFolder：POST /paper-folders，body 原样", async () => {
    const calls = stubFetch(FOLDER, 201);
    const created = await createPaperFolder({ name: "初三" });
    expect(created).toEqual(FOLDER);
    expect(calls[0]!.url).toBe("/api/paper-folders");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ name: "初三" });
  });

  it("updatePaperFolder：只传 name 时，请求体里没有 parentId 这个键（缺省 = 不动）", async () => {
    const calls = stubFetch(FOLDER);
    await updatePaperFolder("f-1", { name: "高三" });
    expect(calls[0]!.url).toBe("/api/paper-folders/f-1");
    expect(calls[0]!.init.method).toBe("PATCH");
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(body).toEqual({ name: "高三" });
    expect("parentId" in body).toBe(false);
  });

  it("updatePaperFolder：显式 parentId: null 原样进请求体（移到根）", async () => {
    const calls = stubFetch(FOLDER);
    await updatePaperFolder("f-1", { parentId: null });
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(body).toEqual({ parentId: null });
    expect(Object.prototype.hasOwnProperty.call(body, "parentId")).toBe(true);
  });

  it("updatePaperFolder：显式 parentId 指向另一个文件夹（移动）", async () => {
    const calls = stubFetch(FOLDER);
    await updatePaperFolder("f-1", { parentId: "f-0" });
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(body).toEqual({ parentId: "f-0" });
  });

  it("deletePaperFolder：DELETE /paper-folders/{id}（204）", async () => {
    const calls = stubFetch(null, 204);
    await expect(deletePaperFolder("f-1")).resolves.toBeUndefined();
    expect(calls[0]!.url).toBe("/api/paper-folders/f-1");
    expect(calls[0]!.init.method).toBe("DELETE");
  });

  it("folderId 做 URL 编码", async () => {
    const calls = stubFetch(FOLDER);
    await updatePaperFolder("f/1?x", { name: "x" });
    expect(calls[0]!.url).toBe("/api/paper-folders/f%2F1%3Fx");
  });
});

describe("invalidatePaperLibrary", () => {
  it("失效 qk.paperLibrary()", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidatePaperLibrary(client);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ queryKey: qk.paperLibrary() });
  });
});
