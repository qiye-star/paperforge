/** 变式对话框收尾时页面级 `.bank-notice` 的文案（`BankPage` 用；旧 `QuestionBank.tsx` 的 `acceptVariations`/`discardVariations`）。 */
import type { components } from "@jianti/api-client";

export type VariationQualityMode = components["schemas"]["VariationQualityMode"];

/** 采用成功（旧版：只有独立审校才补「审校记录已随题保存」）。 */
export function variationAcceptedNotice(accepted: number, qualityMode: VariationQualityMode): string {
  return `已采用 ${accepted} 道变式题并加入原题文件夹${qualityMode === "reviewed" ? "，审校记录已随题保存" : ""}`;
}

/** 放弃本批成功。 */
export const VARIATION_DISCARDED_NOTICE = "本批候选题已放弃，正式题库没有发生变化";
