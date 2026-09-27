/**
 * 共用材料写路径的请求形状（docs/rebuild/10d §三）。只测纯异步函数，不引入 React/DOM；`fetch` 用 stub。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { createDocumentMaterial, deleteDocumentMaterial, patchDocumentMaterial } from "./materials";

interface FetchCall {
  url: string;
  init: RequestInit;
}

const MATERIAL = {
  id: "m-1",
  sectionId: "s-2",
  ordinal: 0,
  content: "阅读材料",
  pageNumber: 2,
  regions: [],
  origin: "manual",
  questionIds: ["q-3", "q-4"],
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

describe("共用材料", () => {
  it("createDocumentMaterial：POST /documents/{id}/materials，body 原样", async () => {
    const calls = stubFetch(MATERIAL, 201);
    const created = await createDocumentMaterial("doc-1", {
      sectionId: "s-2",
      content: "",
      questionIds: ["q-3", "q-4"],
    });
    expect(created.id).toBe("m-1");
    expect(calls[0]!.url).toBe("/api/documents/doc-1/materials");
    expect(calls[0]!.init.method).toBe("POST");
    expect(new Headers(calls[0]!.init.headers).get("Content-Type")).toBe("application/json");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      sectionId: "s-2",
      content: "",
      questionIds: ["q-3", "q-4"],
    });
  });

  it("patchDocumentMaterial：PATCH /documents/{id}/materials/{mid}，只带要改的字段", async () => {
    const calls = stubFetch(MATERIAL);
    await patchDocumentMaterial("doc-1", "m-1", { questionIds: ["q-4"] });
    expect(calls[0]!.url).toBe("/api/documents/doc-1/materials/m-1");
    expect(calls[0]!.init.method).toBe("PATCH");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ questionIds: ["q-4"] });
  });

  it("deleteDocumentMaterial：DELETE /documents/{id}/materials/{mid}（204）", async () => {
    const calls = stubFetch(null, 204);
    await expect(deleteDocumentMaterial("doc-1", "m-1")).resolves.toBeUndefined();
    expect(calls[0]!.url).toBe("/api/documents/doc-1/materials/m-1");
    expect(calls[0]!.init.method).toBe("DELETE");
  });

  it("两段 id 都做 URL 编码", async () => {
    const calls = stubFetch(MATERIAL);
    await patchDocumentMaterial("doc/1", "m?1", { content: "x" });
    expect(calls[0]!.url).toBe("/api/documents/doc%2F1/materials/m%3F1");
  });
});
