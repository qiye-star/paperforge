/**
 * 运营内容三个查询模块（公共题库 / 标签目录 / 组卷预设）的请求形状：路径、方法、请求体、查询参数、失效前缀。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { qk } from "./keys";
import {
  adoptPublicQuestions,
  fetchPublicQuestion,
  fetchPublicQuestions,
  fetchSchoolQuestionPool,
  republishPublicQuestion,
  takedownPublicQuestion,
  updatePublicQuestion,
} from "./platformPublicBank";
import { createTag, deleteTag, fetchTagCatalog, tagCatalogBase, updateTag } from "./tagCatalog";
import {
  createPresetVersion,
  fetchPlatformPaperPresets,
  publishPresetVersion,
  retirePresetVersion,
  updatePresetDraft,
} from "./platformPaperPresets";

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
      if (status === 204) return new Response(null, { status });
      return new Response(JSON.stringify(responseBody), { status, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

const body = (call: FetchCall | undefined) => JSON.parse(String(call?.init.body));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("platformPublicBank 请求形状", () => {
  it("待采纳池：GET，只带有值的筛选（含 adopted=false）", async () => {
    const calls = stubFetch({ items: [], pagination: {} });
    await fetchSchoolQuestionPool({ page: 2, tenantId: "t-1", q: "函数", subject: "", stage: "middle", adopted: false });
    expect(calls[0]?.url).toBe("/api/platform/school-questions?page=2&tenantId=t-1&q=%E5%87%BD%E6%95%B0&stage=middle&adopted=false");
    expect(calls[0]?.init.method ?? "GET").toBe("GET");
  });

  it("采纳：POST /platform/public-questions/adopt + questionIds", async () => {
    const calls = stubFetch({ adopted: 1, alreadyAdopted: 0, failed: 0, results: [] });
    await adoptPublicQuestions({ questionIds: ["a", "b"] });
    expect(calls[0]?.url).toBe("/api/platform/public-questions/adopt");
    expect(calls[0]?.init.method).toBe("POST");
    expect(body(calls[0])).toEqual({ questionIds: ["a", "b"] });
  });

  it("公共题库列表 / 详情 / 修正 / 下架 / 重新上架", async () => {
    const calls = stubFetch({});
    await fetchPublicQuestions({ status: "taken_down", q: "x" });
    await fetchPublicQuestion("q/1");
    await updatePublicQuestion("q-1", { stem: "新题干", tags: ["函数"] });
    await takedownPublicQuestion("q-1");
    await republishPublicQuestion("q-1");
    expect(calls.map((call) => [call.init.method ?? "GET", call.url])).toEqual([
      ["GET", "/api/platform/public-questions?status=taken_down&q=x"],
      ["GET", "/api/platform/public-questions/q%2F1"],
      ["PATCH", "/api/platform/public-questions/q-1"],
      ["POST", "/api/platform/public-questions/q-1/takedown"],
      ["POST", "/api/platform/public-questions/q-1/republish"],
    ]);
    expect(body(calls[2])).toEqual({ stem: "新题干", tags: ["函数"] });
  });

  it("没有删除函数；qk 各 key 都在 platformPublicBank 前缀之下", async () => {
    const mod = await import("./platformPublicBank");
    expect(Object.keys(mod).filter((name) => /delete/i.test(name))).toEqual([]);
    const prefix = qk.platformPublicBank();
    for (const key of [qk.platformSchoolPool({}), qk.platformPublicQuestions({}), qk.platformPublicQuestion("q")]) {
      expect(key.slice(0, prefix.length)).toEqual([...prefix]);
    }
  });
});

describe("tagCatalog 请求形状（运营 / 校管两组端点）", () => {
  it("基础路径", () => {
    expect(tagCatalogBase("platform")).toBe("/platform/tag-catalog");
    expect(tagCatalogBase("school")).toBe("/school/tag-catalog");
  });

  it("列表：按学科学段查询", async () => {
    const calls = stubFetch({ items: [] });
    await fetchTagCatalog("platform", { subject: "数学", stage: "middle" });
    await fetchTagCatalog("school", {});
    expect(calls[0]?.url).toBe("/api/platform/tag-catalog?subject=%E6%95%B0%E5%AD%A6&stage=middle");
    expect(calls[1]?.url).toBe("/api/school/tag-catalog");
  });

  it("新增 / 改名 / 调整 / 删除（DELETE 无请求体）", async () => {
    const calls = stubFetch({});
    await createTag("school", { subject: "数学", stage: "middle", name: "二次函数", parentId: null });
    await updateTag("platform", "t-1", { name: "改名" });
    await updateTag("platform", "t-1", { parentId: "t-2", sortOrder: 3, retired: true });
    expect(calls[0]?.url).toBe("/api/school/tag-catalog");
    expect(calls[0]?.init.method).toBe("POST");
    expect(body(calls[0])).toEqual({ subject: "数学", stage: "middle", name: "二次函数", parentId: null });
    expect(calls[1]?.url).toBe("/api/platform/tag-catalog/t-1");
    expect(calls[1]?.init.method).toBe("PATCH");
    expect(body(calls[2])).toEqual({ parentId: "t-2", sortOrder: 3, retired: true });
    stubFetch(null, 204);
    const deleteCalls = stubFetch(null, 204);
    await deleteTag("school", "t-9");
    expect(deleteCalls[0]?.url).toBe("/api/school/tag-catalog/t-9");
    expect(deleteCalls[0]?.init.method).toBe("DELETE");
    expect(deleteCalls[0]?.init.body).toBeUndefined();
  });

  it("qk：运营与校管互不失效", () => {
    expect(qk.tagCatalog("platform", { subject: "数学" }).slice(0, 2)).toEqual([...qk.tagCatalogAll("platform")]);
    expect(qk.tagCatalogAll("platform")).not.toEqual(qk.tagCatalogAll("school"));
  });
});

describe("platformPaperPresets 请求形状", () => {
  const definition = { name: "预设" } as never;

  it("列表 / 新建 / 改草稿 / 发布 / 停用", async () => {
    const calls = stubFetch([]);
    await fetchPlatformPaperPresets();
    await createPresetVersion("exam", { definition, note: "调整字号" });
    await updatePresetDraft("exam", 3, { definition });
    await publishPresetVersion("exam", 3);
    await retirePresetVersion("exam", 2);
    expect(calls.map((call) => [call.init.method ?? "GET", call.url])).toEqual([
      ["GET", "/api/platform/paper-presets"],
      ["POST", "/api/platform/paper-presets/exam/versions"],
      ["PATCH", "/api/platform/paper-presets/exam/versions/3"],
      ["POST", "/api/platform/paper-presets/exam/versions/3/publish"],
      ["POST", "/api/platform/paper-presets/exam/versions/2/retire"],
    ]);
    expect(body(calls[1])).toEqual({ definition, note: "调整字号" });
  });

  it("qk：运营预设与教师端 paperPresets 是两个前缀", () => {
    expect(qk.platformPaperPresets()).toEqual(["platform", "paper-presets"]);
    expect(qk.paperPresets()).toEqual(["paper-presets"]);
  });
});
