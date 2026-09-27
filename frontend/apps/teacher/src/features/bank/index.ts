/**
 * `features/bank` 的公开入口。目前只有左栏两件（文件夹树 + 教学画像弹窗，Task 13）与 F0
 * 落地的检索纯函数；`BankPage`/检索结果区/批量操作等留给 12 阶段的其余任务补齐。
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
