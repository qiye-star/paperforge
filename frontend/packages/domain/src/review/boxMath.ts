/**
 * 审核台的框选/缩放百分比数学 —— docs/rebuild/10 §2.3（必须原样保留的交互细节）与
 * docs/plan/10 §3.3/§3.10。
 *
 * 零 React、零 DOM：纯数字进、纯数字出。审核台的指针拖拽（`useDragBox`）与数值微调输入框
 * （step 0.1）**共用同一套函数**——这正是 docs/plan/10 §3.3 最后一段说的「从根上消除
 * 『拖拽结果和手动输入对不上』这一整类 bug」的机制，所以它必须住在双方都能 import 的地方
 * （`@jianti/domain`），而不是某个 hook 内部。
 *
 * 坐标一律是 0-100 百分比、原点左上——与后端 `ParsedImage`/`BBox` 以及
 * `@jianti/domain` 的 `pdf/coords.ts` 同一套（硬约束见 `extractImages.ts` 的说明）。
 * 百分比坐标与页面缩放无关，因此拖拽时只需把**像素增量**除以当前元素的
 * `getBoundingClientRect().width/height`（见 `pixelDeltaToPercent`）即可。
 *
 * 边界规则（逐字照搬旧 `ReviewWorkspace.tsx::moveDrag`）：
 *
 *   移动（`applyMove`）：`x ∈ [0, 100-w]`、`y ∈ [0, 100-h]`——把框完整留在页面内，
 *   不允许半个框滑出页面。
 *   缩放（`applyResize`）：`w ∈ [3, 100-x]`、`h ∈ [3, 100-y]`——最小边长 3 个百分点，
 *   防止框被拖成一条零宽线后再也抓不住。
 */

/** 一个百分比框：`x`/`y` 是左上角，`width`/`height` 是边长，单位都是百分点。 */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 缩放时的最小边长（百分点）——docs/plan/10 §3.3 的 `w ∈ [3, 100-x]` 里的 3。 */
export const MIN_BOX_SIZE_PERCENT = 3;

/** 百分比坐标系的常规上界。 */
export const PERCENT_MAX = 100;

/**
 * `Math.min(max, Math.max(min, value))`。`value` 不是有限数（`NaN`/`±Infinity`）时按
 * `min` 处理——输入框里清空后 `Number("") === 0`、而上游任何一处漏进来的 `NaN` 都不该
 * 静默写进状态。
 *
 * 注意 `max < min` 时返回 `max`（`Math.min` 后取的那个），这是刻意的：当一个框已经
 * 比页面还宽（`width > 100`）时，`100 - width < 0`，此时把 `x` 钳到 `100 - width` 让框
 * 的右边界贴住页面右缘，比钳到 0 更合理——与旧实现 `clamp(x, 0, 100 - width)` 的行为
 * 完全一致（旧 `clamp` 是 `Math.min(max, Math.max(min, value))`）。
 */
export function clamp(value: number, min: number, max: number): number {
  const safe = Number.isFinite(value) ? value : min;
  return Math.min(max, Math.max(min, safe));
}

/**
 * 平移一个框——`dx`/`dy` 是百分比增量（由 `pixelDeltaToPercent` 从像素增量换算而来）。
 * 尺寸不变，只把左上角钳在 `[0, 100-w]` / `[0, 100-h]`。
 */
export function applyMove(box: Box, dxPercent: number, dyPercent: number): Box {
  return {
    x: clamp(box.x + dxPercent, 0, PERCENT_MAX - box.width),
    y: clamp(box.y + dyPercent, 0, PERCENT_MAX - box.height),
    width: box.width,
    height: box.height,
  };
}

/**
 * 缩放一个框——`dw`/`dh` 是百分比增量。左上角不动，只把边长钳在
 * `[3, 100-x]` / `[3, 100-y]`。
 */
export function applyResize(box: Box, dwPercent: number, dhPercent: number): Box {
  return {
    x: box.x,
    y: box.y,
    width: clamp(box.width + dwPercent, MIN_BOX_SIZE_PERCENT, PERCENT_MAX - box.x),
    height: clamp(box.height + dhPercent, MIN_BOX_SIZE_PERCENT, PERCENT_MAX - box.y),
  };
}

/** 一个矩形元素在屏幕上的像素尺寸——`getBoundingClientRect()` 的投影。 */
export interface RectSize {
  width: number;
  height: number;
}

/**
 * 像素增量 → 百分比增量：`dx / rect.width * 100`（旧 `moveDrag` 的公式）。
 *
 * `rect` 必须是**当前缩放后**的实际 rect：页面容器用 `style={{ width: zoom + '%' }}`，
 * 所以 rect 已经隐含了 zoom 倍率——同一段像素位移在放大后的页面上换算出的百分比更小，
 * 这正是「百分比坐标与缩放无关」得以成立的原因。测试里显式用两组不同 rect 尺寸钉住这一点。
 *
 * 尺寸非正（元素尚未布局 / 已卸载）或结果不是有限数时返回 0，避免 `NaN` 污染状态。
 */
export function pixelDeltaToPercent(
  dxPixels: number,
  dyPixels: number,
  rect: RectSize,
): { dx: number; dy: number } {
  const dx = rect.width > 0 ? (dxPixels / rect.width) * PERCENT_MAX : 0;
  const dy = rect.height > 0 ? (dyPixels / rect.height) * PERCENT_MAX : 0;
  return {
    dx: Number.isFinite(dx) ? dx : 0,
    dy: Number.isFinite(dy) ? dy : 0,
  };
}
