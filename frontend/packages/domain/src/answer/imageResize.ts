// 学生端拍照上传的压缩计划（docs/rebuild/13 §4.5、全局约束）：长边不超过 2000px、JPEG
// 质量 0.85、单张 10MB、每题最多 3 张。这里只放常量与尺寸计算，真正调用
// `createImageBitmap`/canvas 的部分依赖浏览器 API，放在 `apps/student`（见 brief Task 10）。

/** 压缩后图片长边的像素上限。 */
export const MAX_ANSWER_IMAGE_SIDE = 2000;
/** `canvas.toBlob("image/jpeg", quality)` 的质量参数。 */
export const ANSWER_IMAGE_QUALITY = 0.85;
/** 压缩后单张图片的字节上限（`storage_keys.LIMITS[SUBMISSION]` 的前端镜像）。 */
export const MAX_ANSWER_IMAGE_BYTES = 10 * 1024 * 1024;
/** 每道题最多附几张作答图片（R6）。 */
export const MAX_IMAGES_PER_ANSWER = 3;

/**
 * 按长边不超过 `maxSide` 等比缩放；已经在范围内就原样返回（只取整，不放大）。
 * 长边固定钳到 `maxSide` 本身（而不是分别对宽高取整再各自钳位），避免浮点取整让长边
 * 越界 1px。
 */
export function planResize(
  width: number,
  height: number,
  maxSide: number = MAX_ANSWER_IMAGE_SIDE,
): { width: number; height: number } {
  const w = Math.max(0, width);
  const h = Math.max(0, height);
  const longest = Math.max(w, h);
  if (longest <= maxSide || longest <= 0) {
    return { width: Math.round(w), height: Math.round(h) };
  }
  const scale = maxSide / longest;
  if (w >= h) {
    return { width: maxSide, height: Math.min(maxSide, Math.round(h * scale)) };
  }
  return { width: Math.min(maxSide, Math.round(w * scale)), height: maxSide };
}
