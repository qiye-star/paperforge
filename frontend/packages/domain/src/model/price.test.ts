import { describe, expect, it } from "vitest";

import {
  cachedPriceText,
  contextWindowText,
  dateText,
  formatPriceNumber,
  msToSeconds,
  parsePriceInput,
  parseTimeoutSeconds,
  PRICE_FIELDS,
  priceInputValue,
  priceText,
  secondsToMs,
} from "./price";

describe("价格", () => {
  it("四个价格字段", () => {
    expect(PRICE_FIELDS).toHaveLength(4);
  });

  it("最多 4 位小数，去掉尾随 0", () => {
    expect(formatPriceNumber(18)).toBe("18");
    expect(formatPriceNumber(1.08000001)).toBe("1.08");
    expect(formatPriceNumber(0.00144)).toBe("0.0014");
  });

  it("空白 → null（清空）；负数与非数字被拒", () => {
    expect(parsePriceInput("")).toEqual({ ok: true, value: null });
    expect(parsePriceInput("   ")).toEqual({ ok: true, value: null });
    expect(parsePriceInput("0")).toEqual({ ok: true, value: 0 });
    expect(parsePriceInput(" 3.5 ")).toEqual({ ok: true, value: 3.5 });
    expect(parsePriceInput("-1")).toEqual({ ok: false, error: "价格不能为负数" });
    expect(parsePriceInput("abc")).toEqual({ ok: false, error: "请输入数字" });
  });
});

describe("上下文长度", () => {
  it("按 K / M 缩写", () => {
    expect(contextWindowText(128_000)).toBe("128K");
    expect(contextWindowText(131_072)).toBe("128K");
    expect(contextWindowText(200_000)).toBe("200K");
    expect(contextWindowText(1_048_576)).toBe("1M");
    expect(contextWindowText(2_000_000)).toBe("2M");
    expect(contextWindowText(8_000)).toBe("8K");
  });
});

describe("日期", () => {
  it("无法解析时原样返回", () => {
    expect(dateText("not-a-date")).toBe("not-a-date");
  });
});

describe("卡片价格文本与超时", () => {
  it("价格文本；缓存价留空时说明按普通价计", () => {
    expect(priceText(null)).toBe("—");
    expect(priceText(2.5)).toBe("¥2.5/1M");
    expect(cachedPriceText(null, "输入")).toBe("按输入价");
    expect(cachedPriceText(0.5, "输出")).toBe("¥0.5/1M");
  });

  it("已存的价格原样进输入框，不做四舍五入", () => {
    expect(priceInputValue(null)).toBe("");
    expect(priceInputValue(1.23456789)).toBe("1.23456789");
  });

  it("秒与毫秒互转", () => {
    expect(msToSeconds(90_000)).toBe(90);
    expect(msToSeconds(1_500)).toBe(2);
    expect(secondsToMs(90)).toBe(90_000);
  });

  it("只接受 1–600 的整数秒", () => {
    expect(parseTimeoutSeconds("90")).toEqual({ ok: true, value: 90 });
    expect(parseTimeoutSeconds("1")).toEqual({ ok: true, value: 1 });
    expect(parseTimeoutSeconds("600")).toEqual({ ok: true, value: 600 });
    expect(parseTimeoutSeconds("0").ok).toBe(false);
    expect(parseTimeoutSeconds("601").ok).toBe(false);
    expect(parseTimeoutSeconds("1.5").ok).toBe(false);
    expect(parseTimeoutSeconds("").ok).toBe(false);
  });
});
