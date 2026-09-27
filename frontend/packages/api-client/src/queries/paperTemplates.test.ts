/**
 * 我的模板的请求形状 + 失效行为（docs/rebuild/12 Task 9，D4/R22）。只测纯异步函数，不引入
 * React/DOM；`fetch` 用 stub，`invalidatePaperTemplates` 用真 `QueryClient` + `vi.spyOn`
 * （照 `bank.test.ts::invalidateBank` 的约定）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import {
  createPaperTemplate,
  deletePaperTemplate,
  fetchPaperTemplates,
  invalidatePaperTemplates,
  replacePaperTemplate,
  type PaperTemplate,
} from "./paperTemplates";

interface FetchCall {
  url: string;
  init: RequestInit;
}

const TEMPLATE: PaperTemplate = {
  id: "t-1",
  name: "我的中考模板",
  subject: "数学",
  stage: "middle",
  presetKey: "zhongkao_math",
  adjustables: {
    columns: 1,
    showCandidateInfo: true,
    notice: "",
    sections: [{ id: "choice", title: "选择题", acceptedTypes: ["single"], defaultScore: 4, scoreSequence: [] }],
  },
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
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

describe("fetchPaperTemplates", () => {
  it("GET /paper-templates?subject=&stage=", async () => {
    const calls = stubFetch([TEMPLATE]);
    const templates = await fetchPaperTemplates("数学", "middle");
    expect(templates).toEqual([TEMPLATE]);
    const url = new URL(calls[0]!.url, "http://x");
    expect(url.pathname).toBe("/api/paper-templates");
    expect(Object.fromEntries(url.searchParams.entries())).toEqual({ subject: "数学", stage: "middle" });
  });
});

describe("createPaperTemplate", () => {
  it("POST /paper-templates，body 原样，回执是 PaperTemplateOut", async () => {
    const calls = stubFetch(TEMPLATE, 201);
    const body = {
      name: "我的中考模板",
      subject: "数学",
      stage: "middle" as const,
      presetKey: "zhongkao_math" as const,
      adjustables: TEMPLATE.adjustables,
    };
    const created = await createPaperTemplate(body);
    expect(created).toEqual(TEMPLATE);
    expect(calls[0]!.url).toBe("/api/paper-templates");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(body);
  });
});

describe("replacePaperTemplate", () => {
  it("PUT /paper-templates/{id}，body 原样", async () => {
    const calls = stubFetch(TEMPLATE);
    const body = {
      name: "我的中考模板（改）",
      subject: "数学",
      stage: "middle" as const,
      presetKey: "zhongkao_math" as const,
      adjustables: TEMPLATE.adjustables,
    };
    await replacePaperTemplate("t-1", body);
    expect(calls[0]!.url).toBe("/api/paper-templates/t-1");
    expect(calls[0]!.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(body);
  });

  it("templateId 做 URL 编码", async () => {
    const calls = stubFetch(TEMPLATE);
    await replacePaperTemplate("t/1?x", {
      name: "x",
      subject: "数学",
      stage: "middle",
      presetKey: "zhongkao_math",
      adjustables: TEMPLATE.adjustables,
    });
    expect(calls[0]!.url).toBe("/api/paper-templates/t%2F1%3Fx");
  });
});

describe("deletePaperTemplate", () => {
  it("DELETE /paper-templates/{id}（204）", async () => {
    const calls = stubFetch(null, 204);
    await expect(deletePaperTemplate("t-1")).resolves.toBeUndefined();
    expect(calls[0]!.url).toBe("/api/paper-templates/t-1");
    expect(calls[0]!.init.method).toBe("DELETE");
  });
});

describe("invalidatePaperTemplates", () => {
  it("失效字面量前缀 [\"paper-templates\"]", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidatePaperTemplates(client);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ queryKey: ["paper-templates"] });
  });
});
