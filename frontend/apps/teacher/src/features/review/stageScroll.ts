/**
 * 页面舞台的定位数学 —— docs/rebuild/10d §二.2「框顶落在视口 20% 处」。
 *
 * 纯函数，不碰 DOM：`PageStage` 在 rAF 里把量好的几个 offset 喂进来，测试直接喂数字。
 *
 * **为什么与缩放无关**：bbox 是页面的百分比坐标，而页面元素的 `offsetHeight` 是**当前缩放下**的实际
 * 渲染高度（`.exam-page` 的宽度是 `zoom%`，图片 `height: auto`）。框顶在滚动内容里的位置 =
 * 页包裹层在舞台里的 `offsetTop` + 页面在包裹层里的 `offsetTop`（页码标签留出的 20px）+
 * `bbox.y% × 页面实际高度`——zoom 55/82/120 只改变「页面实际高度」这一个输入，公式不变。
 *
 * `offsetTop` 的参照系是 offsetParent：`.page-stage-continuous` 与 `.exam-page-wrap` 都是
 * `position: relative`（见 globals.css 10d 段），所以包裹层的 `offsetTop` 恰好就是它在舞台滚动内容
 * 里的纵坐标，与 `scrollTop` 同一坐标系；页面的 `offsetTop` 相对包裹层。
 */

/** 框顶落在舞台视口的这个比例处（10d：20%）。 */
export const REVEAL_ANCHOR_RATIO = 0.2;

/**
 * 定位高亮的持续时间（10d §二.2：1.2 秒）。与 globals.css 里 `.question-box-pulse` 的动画总时长
 * （0.6s × 2 次）一致；`prefers-reduced-motion` 下不播动画，只在这段时间里留一圈静态高亮描边。
 */
export const REVEAL_PULSE_MS = 1200;

export interface RevealScrollInput {
  /** `.exam-page-wrap` 在舞台（offsetParent）里的 `offsetTop`。 */
  wrapperOffsetTop: number;
  /** `.exam-page` 在包裹层里的 `offsetTop`（页码标签的留白）。 */
  pageOffsetTop: number;
  /** `.exam-page` 当前缩放下的实际高度（`offsetHeight`）。 */
  pageHeight: number;
  /** 目标高度，页面百分比（0~100，原点左上）——框的 `bbox.y`，或诊断的 `y`。 */
  yPercent: number;
  /** 舞台可视区高度（`clientHeight`）。 */
  viewportHeight: number;
  anchorRatio?: number;
}

/** 让 `yPercent` 那一行落在视口 `anchorRatio` 处的 `scrollTop`（取整，下限 0；上限由浏览器钳）。 */
export function revealScrollTop({
  wrapperOffsetTop,
  pageOffsetTop,
  pageHeight,
  yPercent,
  viewportHeight,
  anchorRatio = REVEAL_ANCHOR_RATIO,
}: RevealScrollInput): number {
  const y = Math.min(100, Math.max(0, yPercent));
  const targetTop = wrapperOffsetTop + pageOffsetTop + (y / 100) * pageHeight;
  return Math.max(0, Math.round(targetTop - viewportHeight * anchorRatio));
}
