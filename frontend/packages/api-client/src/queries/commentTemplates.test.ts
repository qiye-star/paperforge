/**
 * 评语模板的请求形状 + 失效键（13 追加需求）。只测纯异步函数与失效函数，不引入 React/DOM
 * （照 `paperTemplates.test.ts` 的约定：`fetch` 用 stub，失效用真 `QueryClient` + `vi.spyOn`）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import {
  createCommentTemplate,
  deleteCommentTemplate,
  fetchCommentTemplates,
  invalidateCommentTemplates,
  updateCommentTemplate,
  type CommentTemplate,
} from "./commentTemplates";
import { qk } from "./keys";

interface FetchCall {
  url: string;
  init: RequestInit;
}

const OWN: CommentTemplate = { id: "c-1", kind: "question", text: "注意单位", builtin: false };
const BUILTIN: CommentTemplate = { id: null, kind: "question", text: "没有作答", builtin: true };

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

describe("qk.commentTemplates", () => {
  it("按类别分 key，不传类别是公共前缀", () => {
    expect(qk.commentTemplates("question")).toEqual(["commentTemplates", "question"]);
    expect(qk.commentTemplates("submission")).toEqual(["commentTemplates", "submission"]);
    expect(qk.commentTemplates()).toEqual(["commentTemplates"]);
  });
});

describe("fetchCommentTemplates", () => {
  it("GET /comment-templates?kind=，返回 items", async () => {
    const calls = stubFetch({ items: [OWN, BUILTIN] });
    const items = await fetchCommentTemplates("question");
    expect(items).toEqual([OWN, BUILTIN]);
    const url = new URL(calls[0]!.url, "http://x");
    expect(url.pathname).toBe("/api/comment-templates");
    expect(Object.fromEntries(url.searchParams.entries())).toEqual({ kind: "question" });
    expect(calls[0]!.init.method ?? "GET").toBe("GET");
  });
});

describe("createCommentTemplate", () => {
  it("POST /comment-templates，body 是 { kind, text }", async () => {
    const calls = stubFetch(OWN, 201);
    const created = await createCommentTemplate({ kind: "question", text: "注意单位" });
    expect(created).toEqual(OWN);
    expect(calls[0]!.url).toBe("/api/comment-templates");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ kind: "question", text: "注意单位" });
  });
});

describe("updateCommentTemplate", () => {
  it("PATCH /comment-templates/{id}，body 只有 text，id 做 URL 编码", async () => {
    const calls = stubFetch({ ...OWN, text: "注意单位换算" });
    const updated = await updateCommentTemplate("c/1?x", { text: "注意单位换算" });
    expect(updated.text).toBe("注意单位换算");
    expect(calls[0]!.url).toBe("/api/comment-templates/c%2F1%3Fx");
    expect(calls[0]!.init.method).toBe("PATCH");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ text: "注意单位换算" });
  });
});

describe("deleteCommentTemplate", () => {
  it("DELETE /comment-templates/{id}（204），不带 body", async () => {
    const calls = stubFetch(null, 204);
    await expect(deleteCommentTemplate("c-1")).resolves.toBeUndefined();
    expect(calls[0]!.url).toBe("/api/comment-templates/c-1");
    expect(calls[0]!.init.method).toBe("DELETE");
    expect(calls[0]!.init.body).toBeUndefined();
  });
});

describe("invalidateCommentTemplates", () => {
  it("给类别只失效该类", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateCommentTemplates(client, "submission");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ queryKey: ["commentTemplates", "submission"] });
  });

  it("不给类别失效公共前缀（前缀匹配覆盖两类）", async () => {
    const client = new QueryClient();
    client.setQueryData(qk.commentTemplates("question"), [OWN]);
    client.setQueryData(qk.commentTemplates("submission"), []);
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateCommentTemplates(client);
    expect(spy).toHaveBeenCalledWith({ queryKey: ["commentTemplates"] });
    expect(client.getQueryState(qk.commentTemplates("question"))?.isInvalidated).toBe(true);
    expect(client.getQueryState(qk.commentTemplates("submission"))?.isInvalidated).toBe(true);
  });
});
