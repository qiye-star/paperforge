import { describe, expect, it } from "vitest";

import {
  axisMoney,
  axisNumber,
  beijingDateTimeLabel,
  beijingMonth,
  compactNumber,
  dayLabel,
  daysInMonth,
  exactNumber,
  money,
  monthLabel,
  purposeLabel,
  recordTime,
  shiftMonth,
  tokenText,
} from "./format";

describe("beijingMonth", () => {
  it("按北京时间取月份，而不是 UTC", () => {
    // UTC 9 月 30 日 17:00 = 北京 10 月 1 日 01:00。
    expect(beijingMonth(new Date("2026-09-30T17:00:00Z"))).toBe("2026-10");
    expect(beijingMonth(new Date("2026-09-30T15:59:59Z"))).toBe("2026-09");
  });

  it("跨年同样按北京时间", () => {
    expect(beijingMonth(new Date("2026-12-31T16:30:00Z"))).toBe("2027-01");
  });
});

describe("月份工具", () => {
  it("shiftMonth 跨年前后移动", () => {
    expect(shiftMonth("2026-09", 1)).toBe("2026-10");
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");
    expect(shiftMonth("2026-03", -14)).toBe("2025-01");
  });

  it("monthLabel 是「2026年9月」", () => {
    expect(monthLabel("2026-09")).toBe("2026年9月");
    expect(monthLabel("2026-12")).toBe("2026年12月");
  });

  it("daysInMonth 覆盖大小月与闰年", () => {
    expect(daysInMonth("2026-01")).toBe(31);
    expect(daysInMonth("2026-04")).toBe(30);
    expect(daysInMonth("2026-02")).toBe(28);
    expect(daysInMonth("2024-02")).toBe(29);
    expect(daysInMonth("2100-02")).toBe(28);
    expect(daysInMonth("2000-02")).toBe(29);
  });

  it("dayLabel 去掉前导零", () => {
    expect(dayLabel("2026-09-06")).toBe("9月6日");
  });
});

describe("数字", () => {
  it("exactNumber 带千分位", () => {
    expect(exactNumber(1234567)).toBe("1,234,567");
    expect(exactNumber(0)).toBe("0");
  });

  it("compactNumber 十万以上折成万，亿以上折成亿", () => {
    expect(compactNumber(1234567)).toBe("123.5 万");
    expect(compactNumber(1_000_000)).toBe("100 万");
    expect(compactNumber(99_999)).toBe("99,999");
    expect(compactNumber(250_000_000)).toBe("2.5 亿");
    expect(compactNumber(0)).toBe("0");
  });

  it("axisNumber 整根轴统一单位", () => {
    expect(axisNumber(80_000, 160_000)).toBe("8 万");
    expect(axisNumber(160_000, 160_000)).toBe("16 万");
    expect(axisNumber(15_000, 60_000)).toBe("1.5 万");
    expect(axisNumber(0, 160_000)).toBe("0");
    expect(axisNumber(2_500, 8_000)).toBe("2,500");
    expect(axisNumber(300_000_000, 400_000_000)).toBe("3 亿");
  });

  it("axisMoney 不补零", () => {
    expect(axisMoney(0.45)).toBe("¥0.45");
    expect(axisMoney(0.15)).toBe("¥0.15");
    expect(axisMoney(0)).toBe("¥0");
    expect(axisMoney(12.5)).toBe("¥12.5");
  });

  it("tokenText", () => {
    expect(tokenText(12345)).toBe("12,345 Token");
  });
});

describe("money", () => {
  it("null 是未定价，不是 0 元", () => {
    expect(money(null)).toBe("未定价");
    expect(money(null, "—")).toBe("—");
    expect(money(0)).toBe("¥0.00");
  });

  it("不足 1 元保留 4 位，其余 2 位", () => {
    expect(money(0.06)).toBe("¥0.0600");
    expect(money(0.00012)).toBe("¥0.0001");
    expect(money(12.345)).toBe("¥12.35");
    expect(money(1234.5)).toBe("¥1,234.50");
  });
});

describe("时间", () => {
  it("recordTime 按北京时间", () => {
    expect(recordTime("2026-09-25T18:03:00Z")).toBe("09-26 02:03");
    expect(recordTime("not-a-date")).toBe("—");
  });

  it("beijingDateTimeLabel 用于配额重置时间", () => {
    expect(beijingDateTimeLabel("2026-09-26T16:00:00Z")).toBe("9月27日 00:00");
  });
});

describe("purposeLabel", () => {
  it("五种用途都有中文名", () => {
    expect(purposeLabel("page_extraction")).toBe("识题");
    expect(purposeLabel("variation_generation")).toBe("变式生成");
    expect(purposeLabel("variation_review")).toBe("变式审校");
    expect(purposeLabel("submission_grading")).toBe("批改");
    expect(purposeLabel("connection_test")).toBe("连接测试");
    expect(purposeLabel("tagging")).toBe("学科与标签");
  });
});
