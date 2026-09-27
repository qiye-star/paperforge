/**
 * 待绑定图片写路径的请求形状（docs/rebuild/10e §三）。只测纯异步函数，不引入 React/DOM；`fetch` 用 stub。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { ApiError } from "../errors";
import {
  LOOSE_IMAGE_STATUS_CONFLICT,
  bindLooseImage,
  ignoreLooseImage,
  rebindLooseImage,
  unbindLooseImage,
} from "./looseImages";

interface FetchCall {
  url: string;
  init: RequestInit;
}

const LOOSE_IMAGE = {
  id: "li-1",
  pageNumber: 12,
  bbox: { x: 15, y: 46.4, width: 69, height: 4.5 },
  status: "bound",
  reason: "after_answer",
  candidates: [],
  boundQuestionId: "q-11",
  boundMaterialId: null,
  boundAssetId: "a-9",
};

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

describe("待绑定图片", () => {
  it("bindLooseImage：绑到题——POST …/loose-images/{id}/bind，body 只带 questionId", async () => {
    const calls = stubFetch(LOOSE_IMAGE);
    const bound = await bindLooseImage("doc-1", "li-1", { questionId: "q-11" });
    expect(bound.boundAssetId).toBe("a-9");
    expect(calls[0]!.url).toBe("/api/documents/doc-1/loose-images/li-1/bind");
    expect(calls[0]!.init.method).toBe("POST");
    expect(new Headers(calls[0]!.init.headers).get("Content-Type")).toBe("application/json");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ questionId: "q-11" });
  });

  it("bindLooseImage：绑成材料的图——body 只带 materialId", async () => {
    const calls = stubFetch({ ...LOOSE_IMAGE, boundQuestionId: null, boundMaterialId: "m-1" });
    await bindLooseImage("doc-1", "li-1", { materialId: "m-1" });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ materialId: "m-1" });
  });

  it("bindLooseImage：绑到几道题——body 只带 questionIds（服务端落成共用材料的图，回执里是材料）", async () => {
    const calls = stubFetch({ ...LOOSE_IMAGE, boundQuestionId: null, boundMaterialId: "m-new", boundAssetId: "ma-1" });
    const bound = await bindLooseImage("doc-1", "li-1", { questionIds: ["q-11", "q-12"] });
    expect(bound.boundMaterialId).toBe("m-new");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ questionIds: ["q-11", "q-12"] });
  });

  it("rebindLooseImage：POST …/loose-images/{id}/rebind，请求体同 bind", async () => {
    const calls = stubFetch(LOOSE_IMAGE);
    const rebound = await rebindLooseImage("doc-1", "li-1", { questionId: "q-11" });
    expect(rebound.boundQuestionId).toBe("q-11");
    expect(calls[0]!.url).toBe("/api/documents/doc-1/loose-images/li-1/rebind");
    expect(calls[0]!.init.method).toBe("POST");
    expect(new Headers(calls[0]!.init.headers).get("Content-Type")).toBe("application/json");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ questionId: "q-11" });
    await rebindLooseImage("doc-1", "li-1", { materialId: "m-1" });
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ materialId: "m-1" });
  });

  it("rebindLooseImage：图不是 bound 时 409 loose_image_status_conflict，不自动重试", async () => {
    const calls = stubFetch(
      {
        type: "about:blank",
        title: "loose_image_status_conflict",
        status: 409,
        code: LOOSE_IMAGE_STATUS_CONFLICT,
        detail: "这张图片还没有绑定",
        extra: {},
        retryable: false,
      },
      409,
    );
    const failure = await rebindLooseImage("doc-1", "li-1", { questionIds: ["q-1", "q-2"] }).catch((error: unknown) => error);
    expect((failure as ApiError).code).toBe(LOOSE_IMAGE_STATUS_CONFLICT);
    expect(calls).toHaveLength(1);
  });

  it("ignoreLooseImage / unbindLooseImage：各自的 POST，没有请求体", async () => {
    const calls = stubFetch({ ...LOOSE_IMAGE, status: "ignored", boundQuestionId: null, boundAssetId: null });
    const ignored = await ignoreLooseImage("doc-1", "li-1");
    expect(ignored.status).toBe("ignored");
    await unbindLooseImage("doc-1", "li-1");
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([
      ["POST", "/api/documents/doc-1/loose-images/li-1/ignore"],
      ["POST", "/api/documents/doc-1/loose-images/li-1/unbind"],
    ]);
    expect(calls.every((call) => call.init.body === undefined)).toBe(true);
  });

  it("两段 id 都做 URL 编码", async () => {
    const calls = stubFetch(LOOSE_IMAGE);
    await unbindLooseImage("doc/1", "li?1");
    expect(calls[0]!.url).toBe("/api/documents/doc%2F1/loose-images/li%3F1/unbind");
  });

  it("状态冲突是 409 loose_image_status_conflict——业务代码按 code 分支，POST 不自动重试", async () => {
    const calls = stubFetch(
      {
        type: "about:blank",
        title: "loose_image_status_conflict",
        status: 409,
        code: LOOSE_IMAGE_STATUS_CONFLICT,
        detail: "这张图片已经处理过了",
        extra: {},
        retryable: false,
      },
      409,
    );
    const failure = await ignoreLooseImage("doc-1", "li-1").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).code).toBe(LOOSE_IMAGE_STATUS_CONFLICT);
    expect((failure as ApiError).status).toBe(409);
    expect(calls).toHaveLength(1);
  });
});
