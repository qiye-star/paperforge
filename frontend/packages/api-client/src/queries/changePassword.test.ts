/** 修改自己的密码：请求形状与错误文案（只按错误码分支）。 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => "tok"),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { ApiError } from "../errors";
import { changeOwnPassword, describeChangePasswordError } from "./changePassword";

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

describe("changeOwnPassword", () => {
  it("POSTs both passwords as JSON to /account/change-password and nothing else", async () => {
    const calls = stubFetch({ changed: true });
    await expect(changeOwnPassword({ currentPassword: "old-pass", newPassword: "new-pass" })).resolves.toEqual({
      changed: true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/account/change-password");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ currentPassword: "old-pass", newPassword: "new-pass" });
    // 密码值不进 URL / 查询串。
    expect(calls[0]!.url).not.toContain("?");
    expect(calls[0]!.url).not.toContain("old-pass");
    expect(calls[0]!.url).not.toContain("new-pass");
  });
});

describe("describeChangePasswordError", () => {
  const of = (code: string) => describeChangePasswordError(new ApiError(code, 422, "english server text", {}));

  it("maps each code to Chinese copy, by code and not by server text", () => {
    expect(of("current_password_invalid")).toBe("当前密码不正确");
    expect(of("password_unchanged")).toContain("不能与当前密码相同");
    expect(of("validation_failed")).toContain("6～64 位");
    expect(of("user_not_resettable")).toContain("找不到你在账号服务中的账号");
    expect(of("casdoor_admin_unavailable")).toContain("联系管理员");
    expect(of("casdoor_admin_failed")).toContain("密码没有改变");
    expect(of("unauthenticated")).toContain("重新登录");
    expect(of("weird_code")).toContain("weird_code");
    expect(of("current_password_invalid")).not.toContain("english");
  });

  it("treats a non-ApiError (network failure) as a retryable network problem", () => {
    expect(describeChangePasswordError(new TypeError("Failed to fetch"))).toContain("网络异常");
  });
});
