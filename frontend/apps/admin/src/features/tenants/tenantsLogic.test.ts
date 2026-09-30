/** 租户 / 用户页的纯逻辑：错误码映射（只按 code）、恢复窗口、金额、确认名称。 */
import { describe, expect, it } from "vitest";

import { ApiError } from "@jianti/api-client";

import { describeUserError } from "../users/errorMessages";
import { describeTenantError } from "./errorMessages";
import { canRestore, formatCost, loginLink, nameConfirmed, restoreDaysLeft, statusView } from "./tenantsModel";

function apiError(code: string, detail = "服务端文案不该出现"): ApiError {
  return new ApiError(code, 409, detail, {});
}

describe("describeTenantError", () => {
  it.each([
    ["tenant_name_mismatch", "名称与租户名称不一致"],
    ["tenant_restore_window_passed", "90 天恢复期"],
    ["casdoor_admin_unavailable", "未配置管理凭据"],
    ["casdoor_admin_failed", "账号服务调用失败"],
    ["invitation_exists", "待接受的邀请"],
    ["tenant_deleted", "已被删除"],
    ["tenant_not_deleted", "并未被删除"],
  ])("maps %s to Chinese copy", (code, fragment) => {
    const text = describeTenantError(apiError(code));
    expect(text).toContain(fragment);
    expect(text).not.toContain("服务端文案");
  });

  it("branches on code only, never on detail text", () => {
    // detail 里写着别的码的文案，也不影响映射结果。
    expect(describeTenantError(apiError("tenant_name_mismatch", "已超过 90 天恢复期"))).toContain("名称与租户名称不一致");
  });

  it("falls back to the code for unknown errors and to a network message for non-API errors", () => {
    expect(describeTenantError(apiError("something_new"))).toContain("something_new");
    expect(describeTenantError(new TypeError("Failed to fetch"))).toContain("网络异常");
  });
});

describe("describeUserError", () => {
  it("maps cannot_disable_self", () => {
    expect(describeUserError(apiError("cannot_disable_self"))).toContain("不能停用自己");
    expect(describeUserError(apiError("zzz"))).toContain("zzz");
  });
});

describe("tenants model", () => {
  const now = new Date("2026-09-30T00:00:00Z");

  it("computes remaining restore days within the 90-day window", () => {
    expect(restoreDaysLeft(null, now)).toBeNull();
    expect(restoreDaysLeft("2026-09-30T00:00:00Z", now)).toBe(90);
    expect(restoreDaysLeft("2026-07-04T00:00:00Z", now)).toBe(2);
    expect(restoreDaysLeft("2026-01-01T00:00:00Z", now)).toBe(0);
    expect(canRestore({ deletedAt: "2026-07-04T00:00:00Z" }, now)).toBe(true);
    expect(canRestore({ deletedAt: "2026-01-01T00:00:00Z" }, now)).toBe(false);
    expect(canRestore({ deletedAt: null }, now)).toBe(false);
  });

  it("shows a disabled tenant as amber, never red", () => {
    expect(statusView({ status: "disabled", deletedAt: null })).toEqual({ label: "已停用", tone: "orange" });
    expect(statusView({ status: "disabled", deletedAt: "2026-09-01T00:00:00Z" })).toEqual({ label: "已删除", tone: "gray" });
    expect(statusView({ status: "active", deletedAt: null }).tone).toBe("green");
  });

  it("formats unpriced cost as a dash instead of zero", () => {
    expect(formatCost(null)).toBe("—");
    expect(formatCost("12.3")).toBe("¥12.30");
  });

  it("requires the exact name (no trimming)", () => {
    expect(nameConfirmed("实验中学", "实验中学")).toBe(true);
    expect(nameConfirmed("实验中学 ", "实验中学")).toBe(false);
    expect(nameConfirmed("", "")).toBe(false);
  });

  it("builds the login link by tenant kind", () => {
    expect(loginLink("school", "https://x.cn")).toBe("https://x.cn/admin/login");
    expect(loginLink("personal", "https://x.cn")).toBe("https://x.cn/");
  });
});
