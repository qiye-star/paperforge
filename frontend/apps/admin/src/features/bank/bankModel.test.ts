import { describe, expect, it } from "vitest";

import { ApiError } from "@jianti/api-client";

import { contributionBars, describeTakedownError, percentText, selectionState, sharedTimeText, takedownBody, toggleOne, togglePage } from "./bankModel";

describe("selection", () => {
  const page = ["a", "b", "c"];
  it("selectionState 三态", () => {
    expect(selectionState([], new Set())).toBe(false);
    expect(selectionState(page, new Set())).toBe(false);
    expect(selectionState(page, new Set(["a"]))).toBe("mixed");
    expect(selectionState(page, new Set(["a", "b", "c", "z"]))).toBe(true);
  });
  it("togglePage 不动其它页的选择", () => {
    expect([...togglePage(page, new Set(["z"]), true)].sort()).toEqual(["a", "b", "c", "z"]);
    expect([...togglePage(page, new Set(["a", "z"]), false)]).toEqual(["z"]);
  });
  it("toggleOne 不修改入参", () => {
    const before = new Set(["a"]);
    expect([...toggleOne(before, "b")].sort()).toEqual(["a", "b"]);
    expect([...toggleOne(before, "a")]).toEqual([]);
    expect([...before]).toEqual(["a"]);
  });
});

describe("takedownBody", () => {
  it("空白原因不发；有原因去首尾空白", () => {
    expect(takedownBody(["q"], "   ")).toEqual({ questionIds: ["q"] });
    expect(takedownBody(["q"], " 有误 ")).toEqual({ questionIds: ["q"], reason: "有误" });
  });
});

describe("describeTakedownError", () => {
  it("只按 code 分支", () => {
    expect(describeTakedownError(new ApiError("not_found", 404, "随便什么文案", {}))).toContain("已经不在校本库");
    expect(describeTakedownError(new ApiError("weird", 500, "not_found", {}))).toBe("下架失败（weird）");
    expect(describeTakedownError(new Error("x"))).toContain("网络异常");
  });
});

describe("contributionBars", () => {
  it("按共享量降序，条长以最大值为满格；入库为 0 时占比是 null", () => {
    const bars = contributionBars([
      { userId: "1", displayName: "甲", sharedCount: 2, approvedCount: 0 },
      { userId: "2", displayName: "乙", sharedCount: 8, approvedCount: 16 },
      { userId: "3", displayName: "丙", sharedCount: 4, approvedCount: 4 },
    ]);
    expect(bars.map((bar) => bar.userId)).toEqual(["2", "3", "1"]);
    expect(bars.map((bar) => bar.widthPercent)).toEqual([100, 50, 25]);
    expect(bars.map((bar) => bar.shareRate)).toEqual([0.5, 1, null]);
  });
  it("全员为 0 时条长为 0，不出现 NaN", () => {
    const bars = contributionBars([{ userId: "1", displayName: "甲", sharedCount: 0, approvedCount: 3 }]);
    expect(bars[0]?.widthPercent).toBe(0);
    expect(bars[0]?.shareRate).toBe(0);
    expect(percentText(bars[0]!.shareRate)).toBe("0%");
    expect(percentText(null)).toBe("—");
  });
});

describe("sharedTimeText", () => {
  it("北京时间，坏值显示「—」", () => {
    expect(sharedTimeText("2026-09-20T02:05:00Z")).toBe("2026-09-20 10:05");
    expect(sharedTimeText("not-a-date")).toBe("—");
    expect(sharedTimeText(null)).toBe("—");
  });
});
