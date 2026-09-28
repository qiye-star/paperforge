import { describe, expect, it } from "vitest";

import { planResize } from "./imageResize";

describe("planResize", () => {
  it("长边超过上限时按比例缩到 2000px", () => {
    expect(planResize(4000, 3000)).toEqual({ width: 2000, height: 1500 });
  });

  it("横图长边超限时也按比例缩", () => {
    expect(planResize(1000, 4000)).toEqual({ width: 500, height: 2000 });
  });

  it("已经在范围内的尺寸原样返回", () => {
    expect(planResize(1500, 800)).toEqual({ width: 1500, height: 800 });
  });

  it("取整不越界：长边被钳到 maxSide 本身，短边四舍五入也不会超过 maxSide", () => {
    const result = planResize(4001, 1, 2000);
    expect(result.width).toBeLessThanOrEqual(2000);
    expect(result.height).toBeLessThanOrEqual(2000);
    expect(result).toEqual({ width: 2000, height: 0 });
  });

  it("支持自定义 maxSide", () => {
    expect(planResize(200, 100, 100)).toEqual({ width: 100, height: 50 });
  });

  it("零尺寸不抛错", () => {
    expect(planResize(0, 0)).toEqual({ width: 0, height: 0 });
  });
});
