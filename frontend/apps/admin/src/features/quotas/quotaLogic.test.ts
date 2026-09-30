import { describe, expect, it } from "vitest";

import { ApiError } from "@jianti/api-client";

import {
  emptyQuotaForm,
  formFromQuota,
  hasNotice,
  isBlockingNow,
  LIMIT_INVALID_TEXT,
  parseLimit,
  quotaDeleteErrorMessage,
  quotaLevel,
  quotaSaveErrorMessage,
  usagePercent,
  validateQuotaForm,
} from "./quotaLogic";
import { platformQuota } from "./testFixtures";

describe("parseLimit", () => {
  it("空 = 不限(null)；整数与千分位可解析", () => {
    expect(parseLimit("")).toBeNull();
    expect(parseLimit("   ")).toBeNull();
    expect(parseLimit("0")).toBe(0);
    expect(parseLimit("5,000")).toBe(5000);
    expect(parseLimit(" 50 000 000 ")).toBe(50_000_000);
  });

  it("负数、小数、非数字、超出安全整数都不合法", () => {
    for (const text of ["-1", "1.5", "abc", "1e3", "９", "99999999999999999999"]) {
      expect(parseLimit(text), text).toBeUndefined();
    }
  });
});

describe("validateQuotaForm", () => {
  it("合法：留空的限额发 null，onExceed 原样带上", () => {
    const form = emptyQuotaForm("day");
    form.limits.maxPages = "100";
    form.limits.maxVariations = "0";
    form.onExceed = "warn";
    expect(validateQuotaForm(form)).toEqual({
      errors: {},
      body: { maxPages: 100, maxInputTokens: null, maxOutputTokens: null, maxVariations: 0, onExceed: "warn" },
    });
  });

  it("非法：逐字段报错且不产出请求体", () => {
    const form = emptyQuotaForm();
    form.limits.maxPages = "-5";
    form.limits.maxInputTokens = "1.5";
    const result = validateQuotaForm(form);
    expect(result.body).toBeNull();
    expect(result.errors).toEqual({ maxPages: LIMIT_INVALID_TEXT, maxInputTokens: LIMIT_INVALID_TEXT });
  });

  it("formFromQuota 把 null 还原成空输入", () => {
    const form = formFromQuota(platformQuota());
    expect(form.limits).toEqual({ maxPages: "5000", maxInputTokens: "50000000", maxOutputTokens: "", maxVariations: "" });
    expect(form.onExceed).toBe("block");
  });
});

describe("级别与红圈判定", () => {
  it("usagePercent / quotaLevel：80% 起为 near，超额为 over，无上限为 unlimited", () => {
    expect(usagePercent(50, 100)).toBe(50);
    expect(usagePercent(500, 100)).toBe(100);
    expect(usagePercent(1, null)).toBe(0);
    expect(quotaLevel(79, 100, false)).toBe("ok");
    expect(quotaLevel(80, 100, false)).toBe("near");
    expect(quotaLevel(120, 100, true)).toBe("over");
    expect(quotaLevel(10, null, false)).toBe("unlimited");
  });

  it("红圈只给「超额且阻断」：仅告警超额与接近上限都只是提醒", () => {
    const blocking = platformQuota({ breaches: [{ limitName: "max_pages", used: 5001, limit: 5000, blocking: true }] });
    const warnOnly = platformQuota({
      onExceed: "warn",
      breaches: [{ limitName: "max_pages", used: 5001, limit: 5000, blocking: false }],
    });
    const near = platformQuota({ used: { pages: 4500, inputTokens: 0, outputTokens: 0, variations: 0 } });
    expect(isBlockingNow(blocking)).toBe(true);
    expect(isBlockingNow(warnOnly)).toBe(false);
    expect(isBlockingNow(near)).toBe(false);
    expect(hasNotice(blocking)).toBe(false);
    expect(hasNotice(warnOnly)).toBe(true);
    expect(hasNotice(near)).toBe(true);
    expect(hasNotice(platformQuota())).toBe(false);
  });
});

describe("服务端错误码映射（只看 code）", () => {
  const err = (code: string, detail = "任意文案") => new ApiError(code, 400, detail, {});

  it("validation_failed / not_found / forbidden 各有固定说明，不引用 detail", () => {
    expect(quotaSaveErrorMessage(err("validation_failed", "xxx"))).toContain("不小于 0 的整数");
    expect(quotaSaveErrorMessage(err("validation_failed", "xxx"))).not.toContain("xxx");
    expect(quotaSaveErrorMessage(err("not_found"))).toContain("租户不存在");
    expect(quotaSaveErrorMessage(err("forbidden"))).toContain("没有设置配额的权限");
  });

  it("未知 code 才回落到 detail；非 ApiError 视为网络异常", () => {
    expect(quotaSaveErrorMessage(err("internal_error", "数据库忙"))).toContain("数据库忙");
    expect(quotaSaveErrorMessage(new Error("boom"))).toContain("网络异常");
    expect(quotaDeleteErrorMessage(err("not_found"))).toContain("已经不存在");
  });
});
