/**
 * `features/papers` 的公开入口（docs/rebuild/12）：卷面纯组件 `PaperSheet`（Task 10，组卷预览 / 打印页 / 缩略图共用）、
 * 两种数据 → 卷面模型输入的适配（`fromPrintData` / `fromDraft`）、组卷与卷库的错误文案（`describePaperError`）、
 * 组卷工作台页面 `PaperBuilderPage`（Task 12，`/papers/new`、`/papers/:paperId`）。
 */
export { PaperSheet, type PaperSheetProps, type PaperSheetSelection } from "./PaperSheet";
export { fromDraft, fromPrintData, type SheetInputs } from "./sheetInputs";
export { describePaperError } from "./paperErrors";
export { settingsFromIO } from "./settingsIO";
// Task 14：试卷库页（壳内 `/papers`）。
export { PaperLibraryPage } from "./PaperLibraryPage";
export { PrintPage, type PrintPageProps } from "./PrintPage";
// Task 12：组卷工作台（壳外 `/papers/new`、`/papers/:paperId`）。
export { PaperBuilderPage } from "./PaperBuilderPage";
