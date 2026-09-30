/**
 * `features/bank` 的公开入口：题库页容器 `BankPage`（Task 12，唯一持有 URL 状态、查询与写操作的一层）、
 * 左栏两件（文件夹树 + 教学画像弹窗，Task 13）、检索栏与题卡列表（Task 14，纯 props-in / callbacks-out，
 * 无 api-client hook）、选题篮与批量操作栏（Task 15）、变式对话框（Task 16，`variations/`：状态机 + 按幂等键轮询的
 * 会话 hook + 候选审阅）与 F0 落地的检索纯函数（Task 12 补了 `toBankFilters`）。
 */

export { BankPage } from "./BankPage";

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
export * from "./SelectionBar";
export { VariationDialog, type VariationDialogProps } from "./variations/VariationDialog";
export { CandidateReview, type CandidateReviewProps } from "./variations/CandidateReview";
export { useVariationRun, type VariationParams, type VariationRunController } from "./variations/useVariationRun";
export {
  variationRunReducer,
  initialVariationRunState,
  type VariationRunEvent,
  type VariationRunPhase,
  type VariationRunState,
} from "./variations/variationRunMachine";

export {
  BANK_PAGE_SIZE,
  UNFILED,
  UNSET,
  parseBankUrl,
  patchBankUrl,
  toBankFilters,
  toSearchParams,
  type BankRange,
  type BankScope,
  type BankUrlState,
  type SmartDimension,
} from "./bankFilters";
export { describeBankError, describeVisibilityError } from "./bankErrors";
export { OriginBadge, type OriginBadgeProps } from "./OriginBadge";
export { useDebouncedValue } from "./useDebouncedValue";
export { stripLeadingQuestionNumber } from "./questionText";
