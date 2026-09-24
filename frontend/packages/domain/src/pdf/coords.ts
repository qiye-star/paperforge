/**
 * PDF 原生坐标（pt，原点左下，y 向上增长）→ 后端 `ParsedImage` 约定的坐标系（0-100
 * 百分比，原点左上，x 向右、y 向下——见 `jianti_domains.ingestion.schema.ParsedImage`
 * 的硬约束 1）的两个基础换算。
 *
 * `extractImages.ts`（图片坐标）与 `readingOrder.ts`（文字行坐标）各自独立算出坐标，
 * 但两者必须落在同一套坐标系里，`associateImages.ts` 才能直接比较"这张图的 y 落在
 * 哪道题的 y 范围内"——两处如果各自维护一份换算公式，一旦其中一处的取整/边界处理
 * 后续跑偏，比较结果会静默错位，且没有任何类型检查能发现（08b 文档 §4.2 反复强调的
 * 同一类风险）。这个模块存在的唯一理由就是防止这种分叉。
 */

export function ptXToPercent(xPt: number, pageWidth: number): number {
  return (xPt / pageWidth) * 100;
}

/** `yPt` 是 PDF 原生 y（原点左下，向上增长）；返回值是从页面顶部往下量的百分比。 */
export function ptYToPercent(yPt: number, pageHeight: number): number {
  return ((pageHeight - yPt) / pageHeight) * 100;
}
