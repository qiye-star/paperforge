/**
 * `features/bank` 的公开入口：左栏两件（文件夹树 + 教学画像弹窗，Task 13）、检索栏与题卡列表（Task 14，
 * 纯 props-in / callbacks-out，无 api-client hook）、选题篮与批量操作栏（Task 15）与 F0 落地的检索纯函数；
 * `BankPage` 由 11 阶段的其余任务补齐。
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
export { SearchBar, type SearchBarProps, type BankSourceDocumentOut, type BankAnswerStatusFilter } from "./SearchBar";
export { QuestionGrid, type QuestionGridProps, type BankQuestionOut, type Pagination } from "./QuestionGrid";
export { QuestionCard, type QuestionCardProps } from "./QuestionCard";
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
