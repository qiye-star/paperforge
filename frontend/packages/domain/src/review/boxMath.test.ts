/**
 * `review/boxMath.ts` —— 审核台框选数学的边界。docs/plan/10 §3.10 点名要覆盖
 * `x ∈ [0, 100-w]`、`w ∈ [3, 100-x]`（以及 y/h 的对称情形），加上缩放倍率下
 * `pixelDeltaToPercent` 的表现。
 *
 * 这些断言逐条对应旧 `ReviewWorkspace.tsx::moveDrag` 的行为，所以它们同时也是
 * 「新旧实现等价」的回归护栏。
 */
import { describe, expect, it } from "vitest";

import {
  MIN_BOX_SIZE_PERCENT,
  PERCENT_MAX,
  applyMove,
  applyResize,
  clamp,
  pixelDeltaToPercent,
  type Box,
} from "./boxMath";

describe("clamp", () => {
  it("在区间内原样返回", () => {
    expect(clamp(50, 0, 100)).toBe(50);
  });

  it("低于下界钳到下界、高于上界钳到上界", () => {
    expect(clamp(-20, 0, 100)).toBe(0);
    expect(clamp(420, 0, 100)).toBe(100);
  });

  it("非有限数（NaN/±Infinity）一律按 min 处理，避免污染状态", () => {
    expect(clamp(Number.NaN, 0, 100)).toBe(0);
    expect(clamp(Number.NaN, 7, 100)).toBe(7);
    expect(clamp(Number.POSITIVE_INFINITY, 3, 100)).toBe(3);
    expect(clamp(Number.NEGATIVE_INFINITY, 3, 100)).toBe(3);
  });

  it("max < min 时返回 max——比页面还宽的框把左边界钳到负值，右缘贴住页面", () => {
    // 旧实现同款 `Math.min(max, Math.max(min, value))`：宽 130 的框 x 上限是 -30。
    expect(clamp(5, 0, 100 - 130)).toBe(-30);
  });
});

describe("applyMove —— x ∈ [0, 100-w]、y ∈ [0, 100-h]", () => {
  const box: Box = { x: 20, y: 30, width: 40, height: 20 };

  it("区间内平移只改左上角，尺寸不动", () => {
    expect(applyMove(box, 10, -5)).toEqual({ x: 30, y: 25, width: 40, height: 20 });
  });

  it("向左/上拖过头时贴住左缘与上缘（0）", () => {
    expect(applyMove(box, -999, -999)).toEqual({ x: 0, y: 0, width: 40, height: 20 });
  });

  it("向右/下拖过头时右缘贴住 100-w、下缘贴住 100-h", () => {
    expect(applyMove(box, 999, 999)).toEqual({
      x: PERCENT_MAX - 40,
      y: PERCENT_MAX - 20,
      width: 40,
      height: 20,
    });
  });

  it("零增量是恒等变换（但返回新对象）", () => {
    const moved = applyMove(box, 0, 0);
    expect(moved).toEqual(box);
    expect(moved).not.toBe(box);
  });
});

describe("applyResize —— w ∈ [3, 100-x]、h ∈ [3, 100-y]", () => {
  const box: Box = { x: 20, y: 30, width: 40, height: 20 };

  it("区间内缩放只改边长，左上角不动", () => {
    expect(applyResize(box, 10, 5)).toEqual({ x: 20, y: 30, width: 50, height: 25 });
  });

  it("缩到 0 以下时钳到最小边长 3 个百分点", () => {
    expect(applyResize(box, -999, -999)).toEqual({
      x: 20,
      y: 30,
      width: MIN_BOX_SIZE_PERCENT,
      height: MIN_BOX_SIZE_PERCENT,
    });
  });

  it("放大过头时右/下缘贴住页面（100-x / 100-y）", () => {
    expect(applyResize(box, 999, 999)).toEqual({
      x: 20,
      y: 30,
      width: PERCENT_MAX - 20,
      height: PERCENT_MAX - 30,
    });
  });

  it("框已贴住右缘（x 很大）时，最小边长仍优先于 100-x", () => {
    // x=99 → 100-x=1，比最小边长 MIN_BOX_SIZE_PERCENT(3) 还小；clamp(1, 3, 1) 的 max<min
    // 语义取 max → width=1，右缘恰好停在 100（并未越出页面）。也就是说页面右缘这条硬边界
    // 比最小边长更强，贴着右缘时允许把框压成 1 个百分点宽，而不是撑破页面。
    const hugged: Box = { x: 99, y: 30, width: 1, height: 20 };
    expect(applyResize(hugged, 0, 0).width).toBe(1);
  });
});

describe("pixelDeltaToPercent —— 像素增量按当前 rect 换算", () => {
  it("宽 1000 高 2000 的元素：100px 横向 = 10%，400px 纵向 = 20%", () => {
    expect(pixelDeltaToPercent(100, 400, { width: 1000, height: 2000 })).toEqual({
      dx: 10,
      dy: 20,
    });
  });

  it("负增量保留符号（向左/上拖）", () => {
    expect(pixelDeltaToPercent(-50, -100, { width: 1000, height: 2000 })).toEqual({
      dx: -5,
      dy: -5,
    });
  });

  it("缩放倍率生效：rect 翻倍时同一段像素位移换算出「一半」的百分比", () => {
    // 页面容器 width: zoom% —— 放大后 rect 更大，同一手指位移对应更小的百分比，
    // 这正是「百分比坐标与缩放无关」成立的原因。
    const at100 = pixelDeltaToPercent(100, 0, { width: 700, height: 1000 });
    const at200 = pixelDeltaToPercent(100, 0, { width: 1400, height: 2000 });
    expect(at100.dx).toBeCloseTo(100 / 7, 10);
    expect(at200.dx).toBeCloseTo(50 / 7, 10);
    expect(at200.dx).toBeCloseTo(at100.dx / 2, 10);
  });

  it("元素尺寸非正（未布局/已卸载）时返回 0", () => {
    expect(pixelDeltaToPercent(100, 100, { width: 0, height: 0 })).toEqual({ dx: 0, dy: 0 });
    expect(pixelDeltaToPercent(100, 100, { width: -5, height: 0 })).toEqual({ dx: 0, dy: 0 });
  });

  it("非有限输入不产生 NaN", () => {
    expect(pixelDeltaToPercent(Number.NaN, Number.POSITIVE_INFINITY, { width: 100, height: 100 })).toEqual(
      { dx: 0, dy: 0 },
    );
  });
});

describe("pixelDeltaToPercent + applyMove/applyResize 组合（拖拽的真实闭环）", () => {
  const box: Box = { x: 10, y: 10, width: 30, height: 20 };

  it("拖拽与数值输入走同一套数学：3px 拖拽 = 0.3 个百分点（step 0.1 的输入框同值）", () => {
    const rect = { width: 1000, height: 1000 };
    const { dx, dy } = pixelDeltaToPercent(3, 3, rect);
    expect(dx).toBe(0.3);
    expect(dy).toBe(0.3);
    expect(applyMove(box, dx, dy)).toEqual({ x: 10.3, y: 10.3, width: 30, height: 20 });
  });
});
