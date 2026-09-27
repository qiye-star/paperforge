/**
 * `features/bank` 的公开入口：左栏两件（文件夹树 + 教学画像弹窗，Task 13）、选题篮与批量操作栏（Task 15）
 * 与 F0 落地的检索纯函数；`BankPage` 与检索结果区由 11 阶段的其余任务补齐。
 */

export {
  FolderTree,
  MAX_FOLDER_DEPTH,
  validMoveTargets,
  type ActiveSmart,
  type BankFacets,
  type FacetCount,
  type FolderTreeProps,
  type MoveTarget,
} from "./FolderTree";
export {
  TeacherProfileDialog,
  type TeacherProfileDialogProps,
  type TeacherProfileDraft,
} from "./TeacherProfileDialog";
export * from "./SelectionBasket";
export * from "./BulkActions";

export {
  UNFILED,
  UNSET,
  parseBankUrl,
  patchBankUrl,
  toSearchParams,
  type BankUrlState,
  type SmartDimension,
} from "./bankFilters";
export { describeBankError } from "./bankErrors";
export { useDebouncedValue } from "./useDebouncedValue";
