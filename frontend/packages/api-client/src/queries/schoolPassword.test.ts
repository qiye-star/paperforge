/** 校管重置密码与人员关系查询层的请求形状（14-G2）。 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { qk } from "./keys";
import { resetSchoolMemberPassword, resetSchoolStudentPassword } from "./schoolPassword";
import { fetchSchoolPeople } from "./schoolPeople";

function stubFetch(body: unknown, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("school password reset requests", () => {
  it("POSTs to the member and student endpoints with encoded ids and no body", async () => {
    const calls = stubFetch({ userId: "u-1", initialPassword: "Pw-1" });
    await expect(resetSchoolMemberPassword("u/1")).resolves.toEqual({ userId: "u-1", initialPassword: "Pw-1" });
    await resetSchoolStudentPassword("s-1");
    expect(calls[0]!.url.endsWith("/school/members/u%2F1/reset-password")).toBe(true);
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.body).toBeUndefined();
    expect(calls[1]!.url.endsWith("/school/students/s-1/reset-password")).toBe(true);
  });
});

describe("school people request", () => {
  it("asks for archived classes only when requested, and keys the two variants apart", async () => {
    const calls = stubFetch({ members: [], classes: [], teacherClasses: [], counts: {}, truncated: false });
    await fetchSchoolPeople();
    await fetchSchoolPeople(true);
    expect(calls[0]!.url.endsWith("/school/people")).toBe(true);
    expect(calls[1]!.url.endsWith("/school/people?includeArchived=true")).toBe(true);
    expect(qk.schoolPeople(false)).not.toEqual(qk.schoolPeople(true));
    expect(qk.schoolPeople(true).slice(0, 2)).toEqual(["school", "people"]);
  });
});
