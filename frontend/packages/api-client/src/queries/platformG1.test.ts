/**
 * 14 G1 新增的查询层请求形状：租户人员关系、重置密码、待采纳池单题详情，以及新的 query key。
 * 只测纯异步函数（`fetch` 用 stub）；重置密码的 mutation 用真 QueryClient 验证 gcTime: 0 的意图由钩子源码保证，这里测请求。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { qk } from "./keys";
import { fetchPlatformTenantPeople } from "./platformPeople";
import { fetchPublicQuestion, fetchSchoolQuestionDetail } from "./platformPublicBank";
import { resetPlatformUserPassword } from "./userPassword";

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
      return new Response(JSON.stringify(responseBody), { status, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("G1 requests", () => {
  it("GETs the people graph of one tenant", async () => {
    const calls = stubFetch({ classes: [], counts: {}, members: [], teacherClasses: [], truncated: false });
    const people = await fetchPlatformTenantPeople("t 1");
    expect(calls[0]!.url).toContain("/platform/tenants/t%201/people");
    expect(people.truncated).toBe(false);
  });

  it("POSTs reset-password with no body and returns the one-time password", async () => {
    const calls = stubFetch({ userId: "u-1", initialPassword: "Once-1" });
    const result = await resetPlatformUserPassword("u-1");
    expect(calls[0]!.url).toContain("/platform/users/u-1/reset-password");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.body).toBeUndefined();
    expect(result.initialPassword).toBe("Once-1");
  });

  it("GETs the pool question detail and the public question detail from their own paths", async () => {
    const calls = stubFetch({ id: "s-1" });
    await fetchSchoolQuestionDetail("s-1");
    await fetchPublicQuestion("p-1");
    expect(calls[0]!.url).toContain("/platform/school-questions/s-1");
    expect(calls[1]!.url).toContain("/platform/public-questions/p-1");
  });
});

describe("G1 query keys", () => {
  it("hangs tenant people under the tenants prefix so tenant writes invalidate it", () => {
    expect(qk.platformTenantPeople("t-1").slice(0, 2)).toEqual(["platform", "tenants"]);
    expect(qk.platformTenantPeople("t-1")).toEqual(["platform", "tenants", "t-1", "people"]);
  });

  it("hangs the pool detail under the public-bank prefix and never collides with the public detail key", () => {
    expect(qk.platformSchoolPoolQuestion("s-1").slice(0, 2)).toEqual(["platform", "public-bank"]);
    expect(qk.platformSchoolPoolQuestion("x")).not.toEqual(qk.platformPublicQuestion("x"));
  });
});
