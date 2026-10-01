/** 账号资料相关请求形状：添加学生并开通账号、绑定 / 解绑学生邮箱、运营改用户资料、运营切换租户模式。 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { addClassStudent } from "./classes";
import { updatePlatformTenant } from "./platformTenants";
import { updatePlatformUser } from "./platformUsers";
import { setStudentEmail } from "./schoolStudentEmail";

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

describe("addClassStudent with username", () => {
  it("POSTs username in the body and returns the one-time credentials", async () => {
    const calls = stubFetch(
      { id: "s-1", studentNo: "S1", name: "李雷", seatNumber: null, account: null, username: "lilei", initialPassword: "Pw-1" },
      201,
    );
    const created = await addClassStudent("c-1", { studentNo: "S1", name: "李雷", username: "lilei" });
    expect(created.initialPassword).toBe("Pw-1");
    expect(calls[0]!.url).toBe("/api/classes/c-1/students");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ studentNo: "S1", name: "李雷", username: "lilei" });
  });
});

describe("setStudentEmail", () => {
  it("PUTs {email} to the encoded student id; null means unbind", async () => {
    const calls = stubFetch({ userId: "u-1", email: "kid@example.com" });
    await expect(setStudentEmail("s/1", "kid@example.com")).resolves.toEqual({ userId: "u-1", email: "kid@example.com" });
    await setStudentEmail("s-2", null);
    expect(calls[0]!.url).toBe("/api/school/students/s%2F1/email");
    expect(calls[0]!.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ email: "kid@example.com" });
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ email: null });
  });
});

describe("updatePlatformUser", () => {
  it("PATCHes only the given fields", async () => {
    const calls = stubFetch({ id: "u-1", email: "a@b.com", displayName: "新名" });
    await updatePlatformUser("u-1", { displayName: "新名" });
    expect(calls[0]!.url).toBe("/api/platform/users/u-1");
    expect(calls[0]!.init.method).toBe("PATCH");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ displayName: "新名" });
  });
});

describe("updatePlatformTenant with kind", () => {
  it("PATCHes the kind to switch between school and personal mode", async () => {
    const calls = stubFetch({ id: "t-1", kind: "personal" });
    await updatePlatformTenant("t-1", { kind: "personal" });
    expect(calls[0]!.init.method).toBe("PATCH");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ kind: "personal" });
  });
});
