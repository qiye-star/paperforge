/**
 * 班级读写查询层的请求形状 + 失效行为（docs/rebuild/13 Task 9）。只测纯异步函数 + 独立的
 * `invalidateClasses`，不引入 React/DOM；`fetch` 用 stub，失效调用用真 `QueryClient` +
 * `vi.spyOn`（照 `papers.test.ts`/`questionBulk.test.ts` 的约定）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { qk } from "./keys";
import {
  addClassStudent,
  classesListQuery,
  createClass,
  fetchClass,
  fetchClasses,
  fetchStudentAccounts,
  invalidateClasses,
  linkStudentAccount,
  removeClassStudent,
  updateClass,
  type ClassDetail,
  type ClassStudent,
  type ClassSummary,
  type StudentAccount,
} from "./classes";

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

const STUDENT_ACCOUNTS: StudentAccount[] = [
  { userId: "u-1", displayName: "学生甲", email: null, linkedStudentId: null },
];

const CLASS_SUMMARY: ClassSummary = {
  id: "c-1",
  name: "初三 1 班",
  grade: "初三",
  subject: "数学",
  schoolYear: "2025-2026",
  archived: false,
  studentCount: 0,
  myRole: "lead",
};

const CLASS_STUDENT: ClassStudent = {
  id: "s-1",
  studentNo: "S0001",
  name: "演示学生",
  seatNumber: null,
  account: null,
};

const CLASS_DETAIL: ClassDetail = { ...CLASS_SUMMARY, students: [CLASS_STUDENT] };

describe("fetchStudentAccounts", () => {
  it("GET /classes/student-accounts", async () => {
    const calls = stubFetch(STUDENT_ACCOUNTS);
    await expect(fetchStudentAccounts()).resolves.toEqual(STUDENT_ACCOUNTS);
    expect(calls[0]!.url).toBe("/api/classes/student-accounts");
    expect(calls[0]!.init.method ?? "GET").toBe("GET");
  });
});

describe("fetchClasses", () => {
  it("GET /classes，includeArchived 缺省为 false", async () => {
    const calls = stubFetch([CLASS_SUMMARY]);
    await fetchClasses();
    expect(calls[0]!.url).toBe("/api/classes?includeArchived=false");
  });

  it("includeArchived 显式传 true", async () => {
    const calls = stubFetch([CLASS_SUMMARY]);
    await fetchClasses(true);
    expect(calls[0]!.url).toBe("/api/classes?includeArchived=true");
  });
});

describe("createClass", () => {
  it("POST /classes，body 原样", async () => {
    const calls = stubFetch(CLASS_SUMMARY, 201);
    const body = { name: "初三 1 班", grade: "初三", schoolYear: "2025-2026", subject: "数学" };
    const created = await createClass(body);
    expect(created).toEqual(CLASS_SUMMARY);
    expect(calls[0]!.url).toBe("/api/classes");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(body);
  });
});

describe("fetchClass", () => {
  it("GET /classes/{id}，含花名册", async () => {
    const calls = stubFetch(CLASS_DETAIL);
    await expect(fetchClass("c-1")).resolves.toEqual(CLASS_DETAIL);
    expect(calls[0]!.url).toBe("/api/classes/c-1");
  });
});

describe("updateClass", () => {
  it("PATCH /classes/{id}，只传 name 时请求体只有 name 这个键", async () => {
    const calls = stubFetch(CLASS_SUMMARY);
    await updateClass("c-1", { name: "新班名" });
    expect(calls[0]!.url).toBe("/api/classes/c-1");
    expect(calls[0]!.init.method).toBe("PATCH");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ name: "新班名" });
  });
});

describe("addClassStudent", () => {
  it("POST /classes/{id}/students，body 原样", async () => {
    const calls = stubFetch(CLASS_STUDENT, 201);
    const body = { studentNo: "S0001", name: "演示学生" };
    const created = await addClassStudent("c-1", body);
    expect(created).toEqual(CLASS_STUDENT);
    expect(calls[0]!.url).toBe("/api/classes/c-1/students");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(body);
  });
});

describe("removeClassStudent", () => {
  it("DELETE /classes/{id}/students/{studentId}（204）", async () => {
    const calls = stubFetch(null, 204);
    await expect(removeClassStudent("c-1", "s-1")).resolves.toBeUndefined();
    expect(calls[0]!.url).toBe("/api/classes/c-1/students/s-1");
    expect(calls[0]!.init.method).toBe("DELETE");
  });
});

describe("linkStudentAccount", () => {
  it("PUT /classes/{id}/students/{studentId}/account，userId 原样进请求体", async () => {
    const calls = stubFetch(CLASS_STUDENT);
    await linkStudentAccount("c-1", "s-1", { userId: "u-1" });
    expect(calls[0]!.url).toBe("/api/classes/c-1/students/s-1/account");
    expect(calls[0]!.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ userId: "u-1" });
  });

  it("userId: null 解除关联，原样进请求体", async () => {
    const calls = stubFetch(CLASS_STUDENT);
    await linkStudentAccount("c-1", "s-1", { userId: null });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ userId: null });
  });
});

describe("invalidateClasses", () => {
  it("失效字面量前缀 [\"classes\"]（涵盖 classes()/class(id)/studentAccounts()）", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateClasses(client);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenNthCalledWith(1, { queryKey: ["classes"] });
  });
});

describe("班级列表缓存键（终审 C-I1）", () => {
  it("includeArchived 参与 key：两个取值是两个缓存条目，互不覆盖", async () => {
    expect(qk.classesList(false)).not.toEqual(qk.classesList(true));
    expect(classesListQuery(false).queryKey).toEqual(qk.classesList(false));
    expect(classesListQuery(true).queryKey).toEqual(qk.classesList(true));

    const client = new QueryClient();
    stubFetch([CLASS_SUMMARY]);
    await client.fetchQuery(classesListQuery(false));
    vi.unstubAllGlobals();
    stubFetch([CLASS_SUMMARY, { ...CLASS_SUMMARY, id: "c-archived", archived: true }]);
    await client.fetchQuery(classesListQuery(true));

    expect(client.getQueryData<ClassSummary[]>(qk.classesList(false))).toHaveLength(1);
    expect(client.getQueryData<ClassSummary[]>(qk.classesList(true))).toHaveLength(2);
  });

  it("写操作按 [\"classes\"] 前缀失效时，两个取值的列表都被标脏", async () => {
    const client = new QueryClient();
    stubFetch([CLASS_SUMMARY]);
    await client.fetchQuery(classesListQuery(false));
    await client.fetchQuery(classesListQuery(true));
    invalidateClasses(client);
    expect(client.getQueryState(qk.classesList(false))?.isInvalidated).toBe(true);
    expect(client.getQueryState(qk.classesList(true))?.isInvalidated).toBe(true);
  });
});
