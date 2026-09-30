import { describe, expect, it } from "vitest";

import type { RepriceResult } from "@jianti/api-client";

import {
  buildRepriceRequest,
  canApply,
  canPreview,
  cnyText,
  INITIAL_REPRICE_STATE,
  rangeError,
  repriceReducer,
  type RepriceState,
} from "./repriceFlow";

const dry = (over: Partial<RepriceResult> = {}): RepriceResult => ({
  rowCount: 12,
  oldTotalCny: 10,
  newTotalCny: 12.5,
  applied: false,
  abortedReason: null,
  ...over,
});

function previewed(over: Partial<RepriceResult> = {}): RepriceState {
  let state = repriceReducer(INITIAL_REPRICE_STATE, { type: "setFrom", value: "2026-09-01" });
  state = repriceReducer(state, { type: "previewStarted" });
  return repriceReducer(state, { type: "previewSucceeded", result: dry(over) });
}

describe("两步流程", () => {
  it("没演练过不能应用", () => {
    expect(canApply(INITIAL_REPRICE_STATE)).toBe(false);
    expect(repriceReducer(INITIAL_REPRICE_STATE, { type: "applyStarted" }).step).toBe("form");
  });

  it("演练成功后才能应用；应用是第二次显式动作", () => {
    const state = previewed();
    expect(state.step).toBe("preview");
    expect(canApply(state)).toBe(true);
    const applying = repriceReducer(state, { type: "applyStarted" });
    expect(applying.step).toBe("applying");
    const done = repriceReducer(applying, { type: "applySucceeded", result: dry({ applied: true }) });
    expect(done.step).toBe("done");
    expect(done.result?.applied).toBe(true);
    expect(canApply(done)).toBe(false);
  });

  it("改了日期范围，演练结果立即作废，必须重新演练", () => {
    const state = previewed();
    const changed = repriceReducer(state, { type: "setTo", value: "2026-09-15" });
    expect(changed.step).toBe("form");
    expect(changed.result).toBeNull();
    expect(canApply(changed)).toBe(false);
  });

  it("服务端中止（超过行数上限）或没有命中行时不给应用", () => {
    expect(
      canApply(previewed({ abortedReason: "命中 200000 行，超过上限", oldTotalCny: null, newTotalCny: null })),
    ).toBe(false);
    expect(canApply(previewed({ rowCount: 0, oldTotalCny: 0, newTotalCny: 0 }))).toBe(false);
  });

  it("失败后回到能重试的那一步：演练失败回表单，应用失败回演练结果（仍有效）", () => {
    const failedPreview = repriceReducer(repriceReducer(INITIAL_REPRICE_STATE, { type: "previewStarted" }), {
      type: "failed",
      message: "网络中断",
    });
    expect(failedPreview.step).toBe("form");
    expect(failedPreview.error).toBe("网络中断");

    const applying = repriceReducer(previewed(), { type: "applyStarted" });
    const failedApply = repriceReducer(applying, { type: "failed", message: "写入失败" });
    expect(failedApply.step).toBe("preview");
    expect(canApply(failedApply)).toBe(true);
  });

  it("请求进行中不接受改日期", () => {
    const running = repriceReducer(INITIAL_REPRICE_STATE, { type: "previewStarted" });
    expect(repriceReducer(running, { type: "setFrom", value: "2026-01-01" })).toBe(running);
  });
});

describe("日期范围与请求体", () => {
  it("起晚于止是错误；留空表示不限", () => {
    expect(rangeError({ from: "2026-09-10", to: "2026-09-01" })).toBe("开始日期不能晚于结束日期");
    expect(rangeError({ from: "", to: "2026-09-01" })).toBeNull();
    expect(canPreview({ ...INITIAL_REPRICE_STATE, from: "2026-09-10", to: "2026-09-01" })).toBe(false);
  });

  it("演练 apply=false、应用 apply=true；留空的日期不带", () => {
    expect(buildRepriceRequest({ from: "2026-09-01", to: "2026-09-30" }, false)).toEqual({
      from: "2026-09-01",
      to: "2026-09-30",
      apply: false,
    });
    expect(buildRepriceRequest({ from: "", to: "" }, true)).toEqual({ apply: true });
  });

  it("人民币金额两位小数，没有合计显示 —", () => {
    expect(cnyText(12.5)).toBe("¥12.50");
    expect(cnyText(null)).toBe("—");
  });
});
