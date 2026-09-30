/**
 * 学校报表查询模块的请求形状：路径、方法、日期范围与班级参数只在有值时才进查询串。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { qk } from "./keys";
import {
  fetchSchoolAssignments,
  fetchSchoolReportClasses,
  fetchSchoolReportMastery,
  fetchSchoolReportOverview,
  fetchSchoolReportTeachers,
} from "./schoolReports";

interface FetchCall {
  url: string;
  init: RequestInit;
}

function stubFetch(responseBody: unknown = {}) {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(responseBody), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("schoolReports 请求形状", () => {
  it("四个报表端点：GET + 日期范围", async () => {
    const calls = stubFetch();
    const range = { since: "2026-09-01", until: "2026-09-30" };
    await fetchSchoolReportOverview(range);
    await fetchSchoolReportClasses(range);
    await fetchSchoolReportTeachers(range);
    expect(calls.map((call) => call.url)).toEqual([
      "/api/school/reports/overview?since=2026-09-01&until=2026-09-30",
      "/api/school/reports/classes?since=2026-09-01&until=2026-09-30",
      "/api/school/reports/teachers?since=2026-09-01&until=2026-09-30",
    ]);
    for (const call of calls) expect(call.init.method ?? "GET").toBe("GET");
  });

  it("没有范围时不带查询串；空串 / null 被忽略", async () => {
    const calls = stubFetch();
    await fetchSchoolReportOverview();
    await fetchSchoolReportClasses({ since: "", until: null });
    expect(calls.map((call) => call.url)).toEqual(["/api/school/reports/overview", "/api/school/reports/classes"]);
  });

  it("fetchSchoolReportMastery：classId 与范围一起带", async () => {
    const calls = stubFetch();
    await fetchSchoolReportMastery({ classId: "c-1", since: "2026-09-01" });
    await fetchSchoolReportMastery({});
    expect(calls[0]?.url).toBe("/api/school/reports/mastery?classId=c-1&since=2026-09-01");
    expect(calls[1]?.url).toBe("/api/school/reports/mastery");
  });

  it("fetchSchoolAssignments：分页与筛选", async () => {
    const calls = stubFetch({ items: [], pagination: { page: 1, pageSize: 20, total: 0, pageCount: 0 } });
    await fetchSchoolAssignments({ page: 3, pageSize: 20, classId: "c-1", teacherId: "u-2", until: "2026-09-30" });
    expect(calls[0]?.url).toBe("/api/school/assignments?page=3&pageSize=20&classId=c-1&teacherId=u-2&until=2026-09-30");
  });

  it("qk：不同报表种类与参数互不相同", () => {
    expect(qk.schoolReport("overview", {})).not.toEqual(qk.schoolReport("classes", {}));
    expect(qk.schoolReport("mastery", { classId: "a" })).not.toEqual(qk.schoolReport("mastery", { classId: "b" }));
  });
});
