/**
 * `revealScrollTop`（docs/rebuild/10d §二.2「框顶落在视口 20% 处」）的纯数学。
 *
 * 组件侧（`PageStage.test.tsx`）在 55/82/120 三档缩放下用假布局验证接线；这里钉死公式本身：
 * 目标行 = 包裹层 offsetTop + 页面 offsetTop + y% × 页面实际高度，再减去视口高度的 20%。
 */
import { describe, expect, it } from "vitest";

import { REVEAL_ANCHOR_RATIO, revealScrollTop } from "./stageScroll";

describe("revealScrollTop", () => {
  it("框顶落在视口 20% 处", () => {
    // 1000 + 20 + 25% × 1200 = 1320；视口 800 的 20% = 160 → 1160。
    expect(
      revealScrollTop({
        wrapperOffsetTop: 1000,
        pageOffsetTop: 20,
        pageHeight: 1200,
        yPercent: 25,
        viewportHeight: 800,
      }),
    ).toBe(1160);
    expect(REVEAL_ANCHOR_RATIO).toBe(0.2);
  });

  it("同一个百分比位置，页面越大（缩放越大）滚得越远——只有页面实际高度随缩放变", () => {
    const at = (pageHeight: number) =>
      revealScrollTop({ wrapperOffsetTop: 40, pageOffsetTop: 20, pageHeight, yPercent: 50, viewportHeight: 900 });
    // 缩放 55 / 82 / 120（页宽 = zoom% × 800，高按 700:1000）。
    const heights = [55, 82, 120].map((zoom) => ((zoom / 100) * 800 * 1000) / 700);
    expect(heights.map(at)).toEqual(heights.map((height) => Math.round(60 + height / 2 - 180)));
  });

  it("下限钳到 0；y 越界时按 0~100 钳", () => {
    const base = { wrapperOffsetTop: 20, pageOffsetTop: 20, pageHeight: 1000, viewportHeight: 900 };
    expect(revealScrollTop({ ...base, yPercent: 5 })).toBe(0);
    expect(revealScrollTop({ ...base, yPercent: -10 })).toBe(0);
    expect(revealScrollTop({ ...base, yPercent: 150 })).toBe(revealScrollTop({ ...base, yPercent: 100 }));
  });

  it("可以换锚点比例", () => {
    expect(
      revealScrollTop({
        wrapperOffsetTop: 0,
        pageOffsetTop: 0,
        pageHeight: 1000,
        yPercent: 50,
        viewportHeight: 1000,
        anchorRatio: 0.5,
      }),
    ).toBe(0);
  });
});
