/**
 * 试卷读写查询层的请求形状 + 失效行为（docs/rebuild/12 Task 9）。只测纯异步函数 + 独立的
 * `invalidatePapers`，不引入 React/DOM；`fetch` 用 stub，失效调用用真 `QueryClient` + `vi.spyOn`
 * （照 `bank.test.ts`/`questionBulk.test.ts` 的约定）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import {
  copyPaper,
  createPaper,
  deletePaper,
  fetchPaper,
  fetchPaperLibrary,
  fetchPaperPrintData,
  invalidatePapers,
  savePaper,
  smartFillPaper,
  updatePaperMeta,
  type Paper,
  type PaperLibrary,
  type PaperPrintData,
  type PaperSummary,
  type SmartFillResult,
} from "./papers";

interface FetchCall {
  url: string;
  init: RequestInit;
}

const SETTINGS: Paper["settings"] = {
  version: 1,
  presetKey: "classroom_quiz",
  subject: "数学",
  stage: "middle",
  columns: 1,
  showCandidateInfo: true,
  notice: "",
  sections: [{ id: "objective", title: "客观题", acceptedTypes: ["single"], defaultScore: 5, scoreSequence: [] }],
};

const PAPER: Paper = {
  id: "p-1",
  folderId: null,
  title: "期中练习",
  subtitle: "建议用时 90 分钟",
  settings: SETTINGS,
  items: [],
  totalScore: 0,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const PAPER_SUMMARY: PaperSummary = {
  id: "p-1",
  folderId: null,
  title: "期中练习",
  subtitle: "",
  subject: "数学",
  stage: "middle",
  presetKey: "classroom_quiz",
  columns: 1,
  questionCount: 0,
  totalScore: 0,
  assignmentCount: 0,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const PAPER_LIBRARY: PaperLibrary = {
  folders: [{ id: "f-1", parentId: null, name: "初三", paperCount: 1 }],
  papers: [PAPER_SUMMARY],
};

const SMART_FILL_RESULT: SmartFillResult = {
  additions: [],
  shortfall: 20,
  targetTotal: 100,
  total: 80,
};

const PRINT_DATA: PaperPrintData = {
  id: "p-1",
  variant: "student",
  title: "期中练习",
  subtitle: "",
  settings: SETTINGS,
  items: [],
  materials: [],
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

describe("fetchPaperLibrary", () => {
  it("GET /paper-library，回执原样返回", async () => {
    const calls = stubFetch(PAPER_LIBRARY);
    await expect(fetchPaperLibrary()).resolves.toEqual(PAPER_LIBRARY);
    expect(calls[0]!.url).toBe("/api/paper-library");
    expect(calls[0]!.init.method ?? "GET").toBe("GET");
  });
});

describe("fetchPaper", () => {
  it("GET /papers/{id}", async () => {
    const calls = stubFetch(PAPER);
    await expect(fetchPaper("p-1")).resolves.toEqual(PAPER);
    expect(calls[0]!.url).toBe("/api/papers/p-1");
  });

  it("paperId 做 URL 编码", async () => {
    const calls = stubFetch(PAPER);
    await fetchPaper("p/1?x");
    expect(calls[0]!.url).toBe("/api/papers/p%2F1%3Fx");
  });
});

describe("createPaper", () => {
  it("POST /papers，body 原样，回执是 PaperOut", async () => {
    const calls = stubFetch(PAPER, 201);
    const body = { title: "期中练习", subtitle: "", settings: SETTINGS, items: [], folderId: null };
    const created = await createPaper(body);
    expect(created).toEqual(PAPER);
    expect(calls[0]!.url).toBe("/api/papers");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(body);
  });
});

describe("savePaper", () => {
  it("PUT /papers/{id}，body 原样", async () => {
    const calls = stubFetch(PAPER);
    const body = { title: "期中练习", subtitle: "", settings: SETTINGS, items: [] };
    await savePaper("p-1", body);
    expect(calls[0]!.url).toBe("/api/papers/p-1");
    expect(calls[0]!.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(body);
  });
});

describe("updatePaperMeta", () => {
  it("PATCH /papers/{id}，只传 title 时请求体里没有 folderId 这个键（缺省 = 不动）", async () => {
    const calls = stubFetch(PAPER_SUMMARY);
    await updatePaperMeta("p-1", { title: "新标题" });
    expect(calls[0]!.url).toBe("/api/papers/p-1");
    expect(calls[0]!.init.method).toBe("PATCH");
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(body).toEqual({ title: "新标题" });
    expect("folderId" in body).toBe(false);
  });

  it("显式 folderId: null 原样进请求体（移到根）", async () => {
    const calls = stubFetch(PAPER_SUMMARY);
    await updatePaperMeta("p-1", { folderId: null });
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(body).toEqual({ folderId: null });
    expect(Object.prototype.hasOwnProperty.call(body, "folderId")).toBe(true);
  });
});

describe("deletePaper", () => {
  it("DELETE /papers/{id}（204）", async () => {
    const calls = stubFetch(null, 204);
    await expect(deletePaper("p-1")).resolves.toBeUndefined();
    expect(calls[0]!.url).toBe("/api/papers/p-1");
    expect(calls[0]!.init.method).toBe("DELETE");
  });
});

describe("copyPaper", () => {
  it("POST /papers/{id}/copy，无 body", async () => {
    const calls = stubFetch(PAPER_SUMMARY, 201);
    const copied = await copyPaper("p-1");
    expect(copied).toEqual(PAPER_SUMMARY);
    expect(calls[0]!.url).toBe("/api/papers/p-1/copy");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.body).toBeUndefined();
  });
});

describe("smartFillPaper", () => {
  it("POST /papers/smart-fill，body 原样", async () => {
    const calls = stubFetch(SMART_FILL_RESULT);
    const body = { subject: "数学", stage: "middle" as const, targetTotal: 100, sections: [], items: [] };
    const result = await smartFillPaper(body);
    expect(result).toEqual(SMART_FILL_RESULT);
    expect(calls[0]!.url).toBe("/api/papers/smart-fill");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(body);
  });
});

describe("fetchPaperPrintData", () => {
  it("variant 进查询串（student）", async () => {
    const calls = stubFetch(PRINT_DATA);
    await fetchPaperPrintData("p-1", "student");
    const url = new URL(calls[0]!.url, "http://x");
    expect(url.pathname).toBe("/api/papers/p-1/print-data");
    expect(url.searchParams.get("variant")).toBe("student");
  });

  it("variant 进查询串（answers）", async () => {
    const calls = stubFetch({ ...PRINT_DATA, variant: "answers" });
    await fetchPaperPrintData("p-1", "answers");
    const url = new URL(calls[0]!.url, "http://x");
    expect(url.searchParams.get("variant")).toBe("answers");
  });
});

describe("invalidatePapers", () => {
  it("先失效字面量前缀 [\"papers\"]，再失效 [\"bank\"]（题库顶部统计含试卷数）", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidatePapers(client);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenNthCalledWith(1, { queryKey: ["papers"] });
    expect(spy).toHaveBeenNthCalledWith(2, { queryKey: ["bank"] });
  });
});
