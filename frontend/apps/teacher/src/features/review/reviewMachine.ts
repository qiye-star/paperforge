/**
 * 审核工作台的状态机 —— docs/plan/10 §3.2/§3.3、docs/rebuild/10 §2.4b/§4。
 *
 * **纯逻辑，不 import React。** 旧 `components/ReviewWorkspace.tsx`（935 行、27 个
 * `useState`）的全部业务逻辑都塌缩进这一个纯 reducer + 一组纯选择器，这样它能在没有
 * jsdom、没有 DOM 的 Node 环境里被逐 action 单测——这是本阶段单测价值最高的目标
 * （docs/plan/10 §3.10 明说）。
 *
 * 三条硬约束，测试各自钉死一条：
 *
 * 1. **`agreement → consistency`、`section_warnings → sectionGaps`**（docs/plan/10
 *    「契约分歧与裁定」#8/#9）——服务端字段名与前端内部字段名的两处命名接缝，只在
 *    hydrate 时映射一次，之后内部一律用 `consistency`/`sectionGaps`。
 * 2. **两个脏集合每次变更都返回新 `Set` 实例，绝不原地修改**（§3.2）。`withState`
 *    统一保证：任何产生新 state 的分支都会带上全新的 `dirtyQuestionIds` /
 *    `adjustedQuestionIds`；`addId`/`removeId` 也返回新实例。原位 `Set.add` 会让
 *    React 认为状态没变而不重渲染，也会让「保存前先落盘脏题」的快照读到被后续编辑
 *    污染的数据。
 * 3. **`MERGE_SERVER_QUESTIONS` 跳过 `dirtyQuestionIds` 里的题目**（§3.2）——SSE
 *    `done` 触发的重新拉取绝不能把教师正在编辑中、尚未落盘的题目内容覆盖掉。
 *
 * 类型来源：凡是线上已有的形状（`DocumentReviewOut`/`QuestionReviewOut`/…）全部从
 * `@jianti/api-client` 的生成类型取（`components["schemas"][...]`），不手抄；只有两类
 * 东西是客户端独有的、生成类型里必然没有的：`FieldDiffEntry.resolution`（§3.2 明说要
 * 加）与 `TagCatalogEntry`（标签目录端点在本阶段冻结的契约里**不存在**，见文件末注释）。
 */

import { clamp } from "@jianti/domain";
import type { components } from "@jianti/api-client";

type Schemas = components["schemas"];

// ---------------------------------------------------------------------------
// 线上类型别名（来自生成 schema，不手写）
// ---------------------------------------------------------------------------

export type ReviewDocument = Schemas["DocumentOut"];
export type ReviewPage = Schemas["ReviewPageOut"];
export type ReviewAssetKind = Schemas["AssetKind"];
export type ReviewAssetRole = Schemas["AssetRole"];
export type ReviewAssetSource = Schemas["AssetSource"];
export type ReviewQuestionType = Schemas["QuestionType"];
export type ReviewQuestionStatus = Schemas["QuestionStatus"];
export type ReviewAnswerStatus = Schemas["AnswerStatus"];
export type ReviewAnswerSource = Schemas["AnswerSource"];
export type ReviewQuestionOption = Schemas["QuestionOption"];
export type ReviewTag = Schemas["TagOut"];
export type ReviewIntegrityFailure = Schemas["IntegrityFailureOut"];
export type ReviewStats = Schemas["DocumentReviewStats"];
/** 服务端的 `agreement` 字段取值（客户端内部叫 `consistency`，见命名接缝 #8）。 */
export type ExtractionConsistency = Schemas["ExtractionAgreement"];
/** 服务端 `section_warnings[]` 的一项（客户端内部叫 `sectionGaps`，见命名接缝 #9）。 */
export type SectionGapEntry = Schemas["SectionGapOut"];
export type WireSectionReview = Schemas["DocumentSectionReviewOut"];
export type WireQuestionReview = Schemas["QuestionReviewOut"];
export type WireAsset = Schemas["QuestionAssetOut"];
export type WireRegion = Schemas["QuestionRegionOut"];
export type WireFieldDiff = Schemas["QuestionDiffField"];
export type BBox = Schemas["BBox"];
export type ReviewDocumentPayload = Schemas["DocumentReviewOut"];

// ---------------------------------------------------------------------------
// 客户端内部类型
// ---------------------------------------------------------------------------

/** 双路差异一行的处理方式：`用文字层` / `用视觉` / `手工修正`（docs/rebuild/10 §2.4b）。 */
export type ConflictResolution = "text" | "vision" | "manual";

/**
 * 差异行 —— 服务端 `QuestionDiffField`（`WireFieldDiff`）+ 客户端独有的 `resolution`。
 * `resolution === null` 表示尚未处理；全部处理完后该题的一致性重算为 `both_agree`
 * （docs/plan/10 §3.2 的 `RESOLVE_CONFLICT_FIELD`）。
 *
 * 直接复用线上的 `WireFieldDiff` 别名，不再手抄 `field`/`textValue`/`visionValue`/`similarity`
 * 四个字段。`Required<>` 只是把 wire 上可选的 `textValue`/`visionValue`/`similarity` 还原成
 * 客户端归一化后的必填形态——`mapFieldDiff` hydrate 时已把所有缺省补成 `null`，正文里字段
 * 一定存在。
 */
export interface FieldDiffEntry extends Required<WireFieldDiff> {
  resolution: ConflictResolution | null;
}

/** 跨页题目的一个分段框选 —— `QuestionRegionOut` 的镜像，字段名保持一致。 */
export interface ReviewRegion {
  id: string;
  pageId: string | null;
  pageNumber: number;
  bbox: BBox;
  position: number;
}

/**
 * 一张题目图片资产。比 `QuestionAssetOut` 多一个 `page`——线上只有 `pageId`（uuid），
 * 而审核台反复要按页码找图，所以在 hydrate 时用 `pages` 索引把它解出来（解不出为
 * `null`，构图时按「未知页」处理）。
 */
export interface ReviewAsset {
  id: string;
  role: ReviewAssetRole;
  optionKey: string | null;
  kind: ReviewAssetKind;
  source: ReviewAssetSource | null;
  label: string;
  pageId: string | null;
  page: number | null;
  bbox: BBox;
  url: string | null;
  nativeWidth: number | null;
  nativeHeight: number | null;
  position: number;
  cropKey: string | null;
  createdAt: string;
}

/** 审核台里的一题 —— `QuestionReviewOut` 的客户端投影（`agreement` 已改名 `consistency`）。 */
export interface ReviewQuestion {
  id: string;
  sectionId: string;
  number: string;
  type: ReviewQuestionType;
  stem: string;
  options: ReviewQuestionOption[] | null;
  answer: string;
  answerSource: ReviewAnswerSource | null;
  answerStatus: ReviewAnswerStatus;
  analysis: string;
  score: number;
  /** 主页码：`regions[0].pageNumber`（无 regions 时退回线上 `pageNumber`）。 */
  page: number;
  /** 主框：`regions[0].bbox`（无 regions 时退回线上 `bbox`）。 */
  bbox: BBox;
  regions: ReviewRegion[];
  assets: ReviewAsset[];
  /** 标签名列表——旧审核台全程按名字处理（`active.tags.includes(tag)`）。 */
  tags: string[];
  status: ReviewQuestionStatus;
  needsHumanReview: boolean;
  confidence: number;
  consistency: ExtractionConsistency | null;
  fieldDiffs: FieldDiffEntry[];
}

/** 一个分节 —— `DocumentSectionReviewOut` 去掉 `questions`（题目按 `sectionId` 归属）。 */
export interface ReviewSection {
  id: string;
  label: string;
  subject: string | null;
  ordinal: number;
  isQuestionSection: boolean;
  pageFrom: number | null;
  pageTo: number | null;
  missingNumbers: number[];
}

/** 「试卷详情」编辑器的草稿。年份在输入框里是字符串，保存时再转数字（旧实现如此）。 */
export interface DocumentMetaDraft {
  subject: string;
  grade: string;
  year: string;
  examType: string;
  region: string;
  textbook: string;
  school: string;
}

/**
 * 标签目录的一项。**手写**：本阶段冻结的 OpenAPI 契约里没有任何 tag-catalog 端点
 * （旧系统的 `GET/POST /api/tag-catalog` 没有后继，见 `generated/schema.d.ts` 的
 * `TagOut` 注释——它明确说 `tag_catalog` 是另一张表、该文件从不读它）。审核台仍需
 * 「按 {subject, stage} 候选标签」这个能力（docs/rebuild/10 §2.4c），所以先把状态槽位
 * （`tagCatalog` + `SET_TAG_CATALOG`）定下来，等端点落地时组件直接填进来即可，不必再改
 * reducer 的形状。
 */
export interface TagCatalogEntry {
  name: string;
  isPreset: boolean;
}

/** 渲染就绪类错误（`review_not_ready` / `page_content_locked`）——只保留机器可读的字段。 */
export interface ReviewApiError {
  code: string;
  detail: string;
  extra: Record<string, unknown>;
}

/**
 * 拖拽的**已提交**状态。起点快照（按下时的 `clientX/clientY` 与初始 box）刻意**不在这里**
 * ——它存在组件的 `dragRef` 里（docs/plan/10 §3.3）：如果用 reducer 里持续更新的当前框算
 * 增量，裁剪方向会叠加出错。
 */
export interface DragState {
  mode: "move" | "resize";
  questionId: string;
  targetKind: "region" | "asset";
  targetId: string;
  pageNumber: number;
  box: BBox;
}

export type SaveStatus = "idle" | "saving" | "saved" | "error";

export interface SaveUiState {
  status: SaveStatus;
  message: string;
}

export type BulkActionKind = "approve_without_review" | "approve_all" | "remove_all_from_bank";

export interface BulkUiState {
  action: BulkActionKind | null;
  notice: string;
  showUnapprovedSummary: boolean;
}

export interface AnswerImportState {
  importing: boolean;
  message: string;
  unknownNumbers: string[];
  lowConfidenceNumbers: string[];
  missingNumbers: string[];
}

export interface ReextractState {
  questionId: string | null;
}

/** 可编辑字段白名单——`PATCH_QUESTION_FIELD` 的 `field` 参数。 */
export type ReviewEditableField =
  | "number"
  | "type"
  | "stem"
  | "options"
  | "answer"
  | "analysis"
  | "score"
  /**
   * 入库状态（`pending`/`approved`/`needs_attention`）。
   *
   * 单题「保存并通过此题」走这条：改 `status` 会把它标脏，`buildQuestionPatch` 因此带上
   * `status` 发一条 `PATCH /questions/{id}`。**不是**批量入库那条路（那条走批量端点）。
   */
  | "status";

/** 单题重识别成功后要合并回题目的字段（旧 `reextractQuestion` 的 `refreshed` 投影）。 */
export type ReextractPatch = Partial<
  Pick<
    ReviewQuestion,
    | "type"
    | "stem"
    | "options"
    | "answer"
    | "answerSource"
    | "answerStatus"
    | "analysis"
    | "score"
    | "tags"
    | "confidence"
    | "needsHumanReview"
  >
>;

/** 答案导入一批匹配到的题目（服务端只给 id/answer/analysis 时也能用，见 docs/plan/10 裁定 #4）。 */
export interface AnswerImportMatch {
  questionId: string;
  answer?: string;
  analysis?: string;
}

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

export interface ReviewState {
  // 数据（按 id 建 map + order 数组，docs/plan/10 §3.2）
  document: ReviewDocument;
  sections: Record<string, ReviewSection>;
  sectionOrder: string[];
  questions: Record<string, ReviewQuestion>;
  questionOrder: string[];
  pages: Record<string, ReviewPage>;
  pageOrder: string[];
  /** 服务端 `section_warnings` 的客户端名（命名接缝 #9）。非阻断。 */
  sectionGaps: SectionGapEntry[];
  reviewReady: boolean;
  integrityFailure: ReviewIntegrityFailure | null;
  stats: ReviewStats;
  tagCatalog: TagCatalogEntry[];

  // 视图状态
  selectedQuestionId: string | null;
  currentPage: number;
  /** 55~120，步长 8（docs/rebuild/10 §2.3）。reducer 只钳边界，步进由调用方 ±8。 */
  zoom: number;
  boxMode: "region" | "asset";
  selectedAssetId: string | null;

  /** 拖拽的已提交框；起点快照在组件的 ref 里，不在这里。 */
  drag: DragState | null;

  // 脏追踪：两个集合，每次变更都是新 Set 实例
  dirtyQuestionIds: Set<string>;
  /** 框选/分段被改动过的题目——决定「按新题框重新识别」按钮的强调态。 */
  adjustedQuestionIds: Set<string>;

  // 保存 / 批量操作的 UI 状态
  saveState: SaveUiState;
  bulk: BulkUiState;

  // 文档元信息编辑器
  documentMetaDraft: DocumentMetaDraft;
  documentMetaMessage: string;

  // 答案导入子状态
  answerImport: AnswerImportState;

  // 单题重识别
  reextract: ReextractState;

  // 就绪/接口错误（`review_not_ready` 等，docs/rebuild/10 §2.5）
  lastApiError: ReviewApiError | null;
}

// ---------------------------------------------------------------------------
// 动作（按 docs/plan/10 §3.2 的分类组织）
// ---------------------------------------------------------------------------

export type ReviewAction =
  // 数据注入 / 合并
  | { type: "HYDRATE"; payload: ReviewDocumentPayload }
  | { type: "MERGE_SERVER_QUESTIONS"; payload: ReviewDocumentPayload }
  // 选择 / 视图
  | { type: "SELECT_QUESTION"; questionId: string; pageNumber?: number }
  | { type: "SELECT_ASSET"; questionId: string; assetId: string }
  | { type: "SET_BOX_MODE"; mode: "region" | "asset" }
  | { type: "SET_CURRENT_PAGE"; pageNumber: number }
  | { type: "SET_ZOOM"; zoom: number }
  // 拖拽生命周期（指针拖拽与数值输入共用 PATCH_BOX）
  | { type: "START_DRAG"; drag: DragState }
  | { type: "PATCH_BOX"; box: BBox }
  | { type: "END_DRAG" }
  // region 管理
  | { type: "ADD_REGION"; questionId: string; pageNumber: number }
  | { type: "REMOVE_REGION"; questionId: string; pageNumber: number }
  // 资产管理
  | {
      type: "PATCH_ASSET_ROLE";
      questionId: string;
      assetId: string;
      role: ReviewAssetRole;
      optionKey?: string | null;
      label?: string;
    }
  | { type: "ASSIGN_OPTION_LETTERS"; questionId: string; assetIds: string[] }
  | { type: "UNGROUP_ASSET"; questionId: string; assetId: string }
  | { type: "REMOVE_ASSET"; questionId: string; assetId: string }
  // 键盘删除（组件已排除输入框内的按键）
  | { type: "DELETE_SELECTED" }
  // 字段编辑
  | { type: "PATCH_QUESTION_FIELD"; questionId: string; field: ReviewEditableField; value: unknown }
  | { type: "ADD_TAG"; questionId: string; tag: string }
  | { type: "REMOVE_TAG"; questionId: string; tag: string }
  | { type: "SET_TAG_CATALOG"; entries: TagCatalogEntry[] }
  // 脏追踪
  | { type: "MARK_QUESTION_DIRTY"; questionId: string }
  | { type: "CLEAR_DIRTY_FLAGS"; questionIds: string[] }
  // 双路差异处理
  | {
      type: "RESOLVE_CONFLICT_FIELD";
      questionId: string;
      field: string;
      resolution: ConflictResolution;
      value?: unknown;
    }
  | { type: "ADOPT_ALL"; source: "text" | "vision" }
  // 分节管理
  | { type: "RENAME_SECTION"; sectionId: string; label: string }
  | { type: "SET_SECTION_SUBJECT"; sectionId: string; subject: string | null }
  | { type: "TOGGLE_SECTION_QUESTION_FLAG"; sectionId: string; isQuestionSection: boolean }
  | { type: "MOVE_QUESTION_TO_SECTION"; questionId: string; sectionId: string }
  // 保存 / 批量操作生命周期
  | { type: "SET_SAVE_STATE"; status: SaveStatus; message?: string }
  | { type: "BULK_STARTED"; action: BulkActionKind }
  | { type: "BULK_SUCCEEDED"; action: BulkActionKind; changed: number; reviewRequired?: number }
  | { type: "BULK_FAILED"; message: string }
  // 文档元信息
  | { type: "SET_DOCUMENT_META_FIELD"; field: keyof DocumentMetaDraft; value: string }
  | { type: "SET_DOCUMENT_META_RESULT"; message: string }
  // 答案导入
  | { type: "ANSWER_IMPORT_STARTED" }
  | {
      type: "ANSWER_IMPORT_BATCH";
      message: string;
      matches?: AnswerImportMatch[];
      unknownNumbers?: string[];
      lowConfidenceNumbers?: string[];
      missingNumbers?: string[];
    }
  | { type: "ANSWER_IMPORT_FINISHED"; message: string }
  // 单题重识别生命周期
  | { type: "REEXTRACT_STARTED"; questionId: string }
  | { type: "REEXTRACT_FINISHED"; questionId: string; patch?: ReextractPatch; error?: string }
  // 就绪错误
  | { type: "SET_API_ERROR"; error: ReviewApiError | null };

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

export const ZOOM_MIN = 55;
export const ZOOM_MAX = 120;
export const ZOOM_STEP = 8;
/** 旧 `ReviewWorkspace.tsx` 的初始缩放。 */
export const DEFAULT_ZOOM = 82;

/** A~H —— 与 `pdf/groupOptions.ts` 的 `OPTION_LETTERS` 同值（图片选项最多 8 张）。 */
export const OPTION_LETTERS = "ABCDEFGH";

const IDLE_SAVE: SaveUiState = { status: "idle", message: "" };

const EMPTY_STATS: ReviewStats = {
  autoIngestCount: 0,
  conflictCount: 0,
  pendingCount: 0,
  questionCount: 0,
  textOnlyCount: 0,
  visionOnlyCount: 0,
  visionSingleCount: 0,
};

const EMPTY_ANSWER_IMPORT: AnswerImportState = {
  importing: false,
  message: "",
  unknownNumbers: [],
  lowConfidenceNumbers: [],
  missingNumbers: [],
};

// ---------------------------------------------------------------------------
// 小工具（全部返回新对象/新 Set，绝不原地改）
// ---------------------------------------------------------------------------

function addId(set: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(set);
  next.add(id);
  return next;
}

function removeIds(set: ReadonlySet<string>, ids: readonly string[]): Set<string> {
  const drop = new Set(ids);
  const next = new Set<string>();
  for (const value of set) if (!drop.has(value)) next.add(value);
  return next;
}

/**
 * 统一构造新的 state：**任何走到这里的分支都会带上全新的两个脏集合实例**
 * （docs/plan/10 §3.2 的硬规则）。调用方可以显式传 `dirtyQuestionIds`/`adjustedQuestionIds`
 * 覆盖；不传则从旧值拷贝一份新的——拷贝本身也是保证「绝不原地修改」的一部分。
 */
function withState(state: ReviewState, patch: Partial<ReviewState>): ReviewState {
  return {
    ...state,
    ...patch,
    dirtyQuestionIds: new Set(patch.dirtyQuestionIds ?? state.dirtyQuestionIds),
    adjustedQuestionIds: new Set(patch.adjustedQuestionIds ?? state.adjustedQuestionIds),
  };
}

function replaceQuestion(
  state: ReviewState,
  questionId: string,
  updated: ReviewQuestion,
): Record<string, ReviewQuestion> {
  return { ...state.questions, [questionId]: updated };
}

/** 改一道题并把它标脏（以及可选的「框选已调整」标记），同时把保存态打回 idle。 */
function editQuestion(
  state: ReviewState,
  questionId: string,
  updater: (question: ReviewQuestion) => ReviewQuestion,
  options?: { adjusted?: boolean },
): ReviewState {
  const current = state.questions[questionId];
  if (!current) return state;
  return withState(state, {
    questions: replaceQuestion(state, questionId, updater(current)),
    dirtyQuestionIds: addId(state.dirtyQuestionIds, questionId),
    adjustedQuestionIds: options?.adjusted
      ? addId(state.adjustedQuestionIds, questionId)
      : state.adjustedQuestionIds,
    saveState: IDLE_SAVE,
  });
}

function sortRegions(regions: readonly ReviewRegion[]): ReviewRegion[] {
  return [...regions].sort((a, b) => a.pageNumber - b.pageNumber || a.position - b.position);
}

function sectionHasQuestions(state: ReviewState, sectionId: string): boolean {
  for (const id of state.questionOrder) {
    if (state.questions[id]?.sectionId === sectionId) return true;
  }
  return false;
}

/** 题号排序：能当数字比的先按数值比（"10" 排在 "9" 之后），否则按字典序。 */
function compareQuestionNumbers(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && a.trim() !== "" && b.trim() !== "") {
    return na - nb;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 下一个未被占用的选项字母；A-H 用完后退化为数字字符串。 */
function nextOptionKey(assets: readonly ReviewAsset[]): string {
  const used = new Set<string>();
  for (const asset of assets) {
    if (asset.role === "option" && asset.optionKey) used.add(asset.optionKey);
  }
  for (const letter of OPTION_LETTERS) {
    if (!used.has(letter)) return letter;
  }
  return String(used.size + 1);
}

function defaultQuestionOptions(): ReviewQuestionOption[] {
  return ["A", "B", "C", "D"].map((key) => ({ key, content: "" }));
}

// ---------------------------------------------------------------------------
// hydrate / merge 的映射
// ---------------------------------------------------------------------------

function metaDraftFromDocument(document: ReviewDocument): DocumentMetaDraft {
  return {
    subject: document.subject ?? "",
    grade: document.grade ?? "",
    year: document.sourceYear != null ? String(document.sourceYear) : "",
    examType: document.sourceExamType ?? "",
    region: document.sourceRegion ?? "",
    textbook: document.sourceTextbook ?? "",
    school: document.sourceSchool ?? "",
  };
}

function mapRegion(region: WireRegion): ReviewRegion {
  return {
    id: region.id,
    pageId: region.pageId ?? null,
    pageNumber: region.pageNumber,
    bbox: { ...region.bbox },
    position: region.position,
  };
}

function mapAsset(asset: WireAsset, pageNumbers: ReadonlyMap<string, number>): ReviewAsset {
  return {
    id: asset.id,
    role: asset.role,
    optionKey: asset.optionKey ?? null,
    kind: asset.kind,
    source: asset.source ?? null,
    label: asset.label,
    pageId: asset.pageId ?? null,
    page: asset.pageId != null ? (pageNumbers.get(asset.pageId) ?? null) : null,
    bbox: { ...asset.bbox },
    url: asset.imageUrl ?? null,
    nativeWidth: asset.nativeWidth ?? null,
    nativeHeight: asset.nativeHeight ?? null,
    position: asset.position,
    cropKey: asset.cropKey ?? null,
    createdAt: asset.createdAt,
  };
}

function mapFieldDiff(diff: WireFieldDiff): FieldDiffEntry {
  return {
    field: diff.field,
    textValue: diff.textValue ?? null,
    visionValue: diff.visionValue ?? null,
    similarity: diff.similarity ?? null,
    resolution: null,
  };
}

/** `QuestionReviewOut` → `ReviewQuestion`；`agreement` 在这里改名成 `consistency`（接缝 #8）。 */
function mapQuestion(
  question: WireQuestionReview,
  pageNumbers: ReadonlyMap<string, number>,
): ReviewQuestion {
  const regions = (question.regions ?? []).map(mapRegion).sort((a, b) => a.pageNumber - b.pageNumber);
  const primary = regions[0];
  return {
    id: question.id,
    sectionId: question.sectionId,
    number: question.number,
    type: question.type,
    stem: question.stem,
    options: question.options ?? null,
    answer: question.answer,
    answerSource: question.answerSource ?? null,
    answerStatus: question.answerStatus,
    analysis: question.analysis,
    score: question.score,
    page: primary?.pageNumber ?? question.pageNumber,
    bbox: primary?.bbox ?? { ...question.bbox },
    regions,
    assets: (question.assets ?? []).map((asset) => mapAsset(asset, pageNumbers)),
    tags: (question.tags ?? []).map((tag) => tag.name),
    status: question.status,
    needsHumanReview: question.needsHumanReview ?? false,
    confidence: question.confidence,
    consistency: question.agreement ?? null,
    fieldDiffs: (question.fieldDiff ?? []).map(mapFieldDiff),
  };
}

function mapSection(section: WireSectionReview): ReviewSection {
  return {
    id: section.id,
    label: section.label,
    subject: section.subject ?? null,
    ordinal: section.ordinal,
    isQuestionSection: section.isQuestionSection,
    pageFrom: section.pageFrom ?? null,
    pageTo: section.pageTo ?? null,
    missingNumbers: [...section.missingNumbers],
  };
}

/** 建「pageId → pageNumber」索引——资产的 `page` 靠它解出来。 */
function pageNumberIndex(pages: readonly ReviewPage[]): Map<string, number> {
  const index = new Map<string, number>();
  for (const page of pages) index.set(page.id, page.pageNumber);
  return index;
}

function mapPages(pages: readonly ReviewPage[]): { pages: Record<string, ReviewPage>; pageOrder: string[] } {
  const map: Record<string, ReviewPage> = {};
  const order: string[] = [];
  for (const page of pages) {
    map[page.id] = page;
    order.push(page.id);
  }
  return { pages: map, pageOrder: order };
}

/** 一个空的初始状态——只在测试/`initReviewState` 的起点用到。 */
export function createEmptyReviewState(document: ReviewDocument): ReviewState {
  return {
    document,
    sections: {},
    sectionOrder: [],
    questions: {},
    questionOrder: [],
    pages: {},
    pageOrder: [],
    sectionGaps: [],
    reviewReady: false,
    integrityFailure: null,
    stats: EMPTY_STATS,
    tagCatalog: [],
    selectedQuestionId: null,
    currentPage: 1,
    zoom: DEFAULT_ZOOM,
    boxMode: "region",
    selectedAssetId: null,
    drag: null,
    dirtyQuestionIds: new Set(),
    adjustedQuestionIds: new Set(),
    saveState: IDLE_SAVE,
    bulk: { action: null, notice: "", showUnapprovedSummary: false },
    documentMetaDraft: metaDraftFromDocument(document),
    documentMetaMessage: "",
    answerImport: EMPTY_ANSWER_IMPORT,
    reextract: { questionId: null },
    lastApiError: null,
  };
}

/**
 * 首次注水（docs/plan/10 §3.2 的 `HYDRATE`）——从 `GET /documents/{id}/review` 的完整
 * 载荷搭出初始状态。视图状态取第一道题/第一页的默认值，脏集合清空。
 *
 * 命名接缝在此落地：`payload.sectionWarnings` → `sectionGaps`（#9），每题的
 * `agreement` → `consistency`（#8，在 `mapQuestion` 里）。
 */
export function initReviewState(payload: ReviewDocumentPayload): ReviewState {
  return reviewReducer(createEmptyReviewState(payload.document), { type: "HYDRATE", payload });
}

// ---------------------------------------------------------------------------
// 双路差异：把「择一」的结果写回题目字段
// ---------------------------------------------------------------------------

/**
 * 字段名 → 题目字段的写入映射。返回 `null` 表示该字段**无法自动写回正文**——服务端产出的
 * `images`/`option_count`/`existence`/`section_label` 这类纯结构维度不在这里（docs/rebuild/08b
 * §6.3 的逐维度仲裁：位置用 A、语义用 B）。调用方据此判断「是否真的算处理掉了」：
 * `RESOLVE_CONFLICT_FIELD` 只是记下 resolution，而 `ADOPT_ALL` 会跳过这些字段，不把它们
 * 静默标成已处理。
 */
function applyFieldResolution(
  question: ReviewQuestion,
  field: string,
  value: unknown,
): Partial<ReviewQuestion> | null {
  switch (field) {
    case "stem":
      return { stem: value == null ? "" : String(value) };
    case "answer":
      return { answer: value == null ? "" : String(value) };
    case "analysis":
      return { analysis: value == null ? "" : String(value) };
    case "number":
      return { number: value == null ? question.number : String(value) };
    case "score": {
      const score = Number(value);
      return { score: Number.isFinite(score) ? score : 0 };
    }
    case "options":
      return { options: Array.isArray(value) ? (value as ReviewQuestionOption[]) : question.options };
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// reducer
// ---------------------------------------------------------------------------

export function reviewReducer(state: ReviewState, action: ReviewAction): ReviewState {
  switch (action.type) {
    // ----- 数据注入 / 合并 ------------------------------------------------

    case "HYDRATE": {
      const { payload } = action;
      const pageNumbers = pageNumberIndex(payload.pages);
      const sections: Record<string, ReviewSection> = {};
      const sectionOrder: string[] = [];
      const questions: Record<string, ReviewQuestion> = {};
      const questionOrder: string[] = [];
      for (const wireSection of payload.sections) {
        sections[wireSection.id] = mapSection(wireSection);
        sectionOrder.push(wireSection.id);
        for (const wireQuestion of wireSection.questions) {
          if (questions[wireQuestion.id]) continue;
          questions[wireQuestion.id] = mapQuestion(wireQuestion, pageNumbers);
          questionOrder.push(wireQuestion.id);
        }
      }
      const { pages, pageOrder } = mapPages(payload.pages);
      const firstQuestionId = questionOrder[0];
      const firstQuestion = firstQuestionId ? questions[firstQuestionId] : undefined;
      return {
        ...createEmptyReviewState(payload.document),
        document: payload.document,
        documentMetaDraft: metaDraftFromDocument(payload.document),
        sections,
        sectionOrder,
        questions,
        questionOrder,
        pages,
        pageOrder,
        // 命名接缝 #9：section_warnings → sectionGaps
        sectionGaps: payload.sectionWarnings.map((gap) => ({
          sectionId: gap.sectionId,
          missingNumbers: [...gap.missingNumbers],
        })),
        reviewReady: payload.reviewReady,
        integrityFailure: payload.integrityFailure,
        stats: payload.stats,
        selectedQuestionId: firstQuestion?.id ?? null,
        currentPage: firstQuestion?.page ?? payload.pages[0]?.pageNumber ?? 1,
        dirtyQuestionIds: new Set(),
        adjustedQuestionIds: new Set(),
      };
    }

    case "MERGE_SERVER_QUESTIONS": {
      const { payload } = action;
      const dirty = state.dirtyQuestionIds;
      const pageNumbers = pageNumberIndex(payload.pages);
      const sections: Record<string, ReviewSection> = {};
      const sectionOrder: string[] = [];
      const questions: Record<string, ReviewQuestion> = {};
      const questionOrder: string[] = [];
      for (const wireSection of payload.sections) {
        sections[wireSection.id] = mapSection(wireSection);
        sectionOrder.push(wireSection.id);
        for (const wireQuestion of wireSection.questions) {
          if (questions[wireQuestion.id]) continue;
          const local = state.questions[wireQuestion.id];
          // 硬规则：脏题保留本地版本，绝不被并发的 SSE 刷新覆盖（docs/plan/10 §3.2）。
          questions[wireQuestion.id] =
            local && dirty.has(wireQuestion.id)
              ? { ...local, sectionId: wireSection.id }
              : mapQuestion(wireQuestion, pageNumbers);
          questionOrder.push(wireQuestion.id);
        }
      }
      // 本地脏、但服务端这次没再返回的题目：保留（本地编辑优先于「服务端删了」的推断，
      // 教师落盘后服务端下一次刷新自会收敛），接在列表末尾并补回它的分节。
      for (const id of state.questionOrder) {
        if (questions[id] || !dirty.has(id)) continue;
        const local = state.questions[id];
        if (!local) continue;
        questions[id] = local;
        questionOrder.push(id);
        const previous = state.sections[local.sectionId];
        if (!sections[local.sectionId] && previous) {
          sections[previous.id] = previous;
          sectionOrder.push(previous.id);
        }
      }
      const { pages, pageOrder } = mapPages(payload.pages);
      const selectedQuestionId =
        state.selectedQuestionId && questions[state.selectedQuestionId]
          ? state.selectedQuestionId
          : (questionOrder[0] ?? null);
      const selected = selectedQuestionId ? questions[selectedQuestionId] : undefined;
      const selectedAssetId =
        state.selectedAssetId && selected?.assets.some((asset) => asset.id === state.selectedAssetId)
          ? state.selectedAssetId
          : null;
      const currentPageExists = payload.pages.some((page) => page.pageNumber === state.currentPage);
      return withState(state, {
        document: payload.document,
        sections,
        sectionOrder,
        questions,
        questionOrder,
        pages,
        pageOrder,
        sectionGaps: payload.sectionWarnings.map((gap) => ({
          sectionId: gap.sectionId,
          missingNumbers: [...gap.missingNumbers],
        })),
        reviewReady: payload.reviewReady,
        integrityFailure: payload.integrityFailure,
        stats: payload.stats,
        selectedQuestionId,
        selectedAssetId,
        currentPage: currentPageExists
          ? state.currentPage
          : (selected?.page ?? payload.pages[0]?.pageNumber ?? 1),
        // 合并期间若正在拖拽，目标可能已被替换——丢掉这次拖拽，已提交框仍在。
        drag: null,
      });
    }

    // ----- 选择 / 视图 ----------------------------------------------------

    case "SELECT_QUESTION": {
      const question = state.questions[action.questionId];
      if (!question) return state;
      return withState(state, {
        selectedQuestionId: question.id,
        selectedAssetId: null,
        boxMode: "region",
        currentPage: action.pageNumber ?? question.page,
        drag: null,
        // 刻意**不**清 `lastApiError`：就绪提示条（`review_not_ready`）里**每一个**非法题号都带
        // 「跳转修正」，改完一个还要回来点下一个。第一次跳转就把整条提示（连同其余非法题号与缺页行）
        // 抹掉，验收 46/47 的多行工作流一步就断了。提示条只由真正重新入库（`approveNow` 开头显式
        // 清空）或下一次 409 更新，选中/翻页不影响它。
      });
    }

    case "SELECT_ASSET": {
      const question = state.questions[action.questionId];
      if (!question) return state;
      const asset = question.assets.find((item) => item.id === action.assetId);
      if (!asset) return state;
      return withState(state, {
        selectedQuestionId: question.id,
        selectedAssetId: asset.id,
        boxMode: "asset",
        currentPage: asset.page ?? question.page,
        drag: null,
      });
    }

    case "SET_BOX_MODE":
      return withState(state, {
        boxMode: action.mode,
        selectedAssetId: action.mode === "region" ? null : state.selectedAssetId,
      });

    case "SET_CURRENT_PAGE":
      return withState(state, { currentPage: action.pageNumber });

    case "SET_ZOOM":
      return withState(state, { zoom: clamp(action.zoom, ZOOM_MIN, ZOOM_MAX) });

    // ----- 拖拽生命周期 --------------------------------------------------

    case "START_DRAG":
      return withState(state, { drag: { ...action.drag, box: { ...action.drag.box } } });

    case "PATCH_BOX": {
      const box = { ...action.box };
      const drag = state.drag;
      const questionId = drag?.questionId ?? state.selectedQuestionId;
      if (!questionId) return state;
      const question = state.questions[questionId];
      if (!question) return state;
      const targetKind = drag?.targetKind ?? state.boxMode;
      if (targetKind === "asset") {
        const assetId = drag?.targetId ?? state.selectedAssetId;
        if (!assetId) return state;
        const assets = question.assets.map((asset) =>
          asset.id === assetId ? { ...asset, bbox: box } : asset,
        );
        return withState(state, {
          questions: replaceQuestion(state, questionId, { ...question, assets }),
          dirtyQuestionIds: addId(state.dirtyQuestionIds, questionId),
          saveState: IDLE_SAVE,
          drag: drag ? { ...drag, box } : null,
        });
      }
      const pageNumber = drag?.pageNumber ?? state.currentPage;
      if (!question.regions.some((region) => region.pageNumber === pageNumber)) return state;
      const regions = sortRegions(
        question.regions.map((region) =>
          region.pageNumber === pageNumber ? { ...region, bbox: box } : region,
        ),
      );
      const primary = regions[0];
      return withState(state, {
        questions: replaceQuestion(state, questionId, {
          ...question,
          regions,
          page: primary?.pageNumber ?? question.page,
          bbox: primary?.bbox ?? question.bbox,
        }),
        dirtyQuestionIds: addId(state.dirtyQuestionIds, questionId),
        adjustedQuestionIds: addId(state.adjustedQuestionIds, questionId),
        saveState: IDLE_SAVE,
        drag: drag ? { ...drag, box } : null,
      });
    }

    case "END_DRAG":
      return withState(state, { drag: null });

    // ----- region 管理 ----------------------------------------------------

    case "ADD_REGION": {
      const question = state.questions[action.questionId];
      if (!question) return state;
      const existing = question.regions.find((region) => region.pageNumber === action.pageNumber);
      if (existing) {
        return withState(state, {
          currentPage: action.pageNumber,
          boxMode: "region",
          selectedAssetId: null,
        });
      }
      const region: ReviewRegion = {
        // 本地临时 id——真正的 id 由服务端在 PUT regions 时分配（组件随后合并回来）。
        id: `local:${question.id}:${action.pageNumber}`,
        pageId: null,
        pageNumber: action.pageNumber,
        bbox: defaultRegionBBox(question.regions, action.pageNumber),
        position: question.regions.length,
      };
      const regions = sortRegions([...question.regions, region]);
      const primary = regions[0];
      return withState(state, {
        questions: replaceQuestion(state, question.id, {
          ...question,
          regions,
          page: primary?.pageNumber ?? question.page,
          bbox: primary?.bbox ?? question.bbox,
        }),
        dirtyQuestionIds: addId(state.dirtyQuestionIds, question.id),
        adjustedQuestionIds: addId(state.adjustedQuestionIds, question.id),
        currentPage: action.pageNumber,
        boxMode: "region",
        selectedAssetId: null,
        saveState: IDLE_SAVE,
        lastApiError: null,
      });
    }

    case "REMOVE_REGION": {
      const question = state.questions[action.questionId];
      if (!question) return state;
      // 该页本就没有分段 → 什么都没删，是真正的空操作（返回原 state 身份）：
      // 不标脏、不产生「未保存更改」，也就不会为一道没变的题多发一次 PATCH。
      if (!question.regions.some((region) => region.pageNumber === action.pageNumber)) return state;
      const regions = sortRegions(
        question.regions.filter((region) => region.pageNumber !== action.pageNumber),
      );
      const primary = regions[0];
      return withState(state, {
        questions: replaceQuestion(state, question.id, {
          ...question,
          regions,
          page: primary?.pageNumber ?? question.page,
          bbox: primary?.bbox ?? question.bbox,
        }),
        dirtyQuestionIds: addId(state.dirtyQuestionIds, question.id),
        adjustedQuestionIds: addId(state.adjustedQuestionIds, question.id),
        saveState: IDLE_SAVE,
      });
    }

    // ----- 资产管理 ------------------------------------------------------

    case "PATCH_ASSET_ROLE": {
      const question = state.questions[action.questionId];
      if (!question) return state;
      const asset = question.assets.find((item) => item.id === action.assetId);
      if (!asset) return state;
      const optionKey =
        action.role === "option"
          ? (action.optionKey ?? asset.optionKey ?? nextOptionKey(question.assets))
          : null;
      const assets = question.assets.map((item) =>
        item.id === asset.id
          ? { ...item, role: action.role, optionKey, label: action.label ?? item.label }
          : item,
      );
      return editQuestion(state, question.id, (current) => ({ ...current, assets }));
    }

    case "ASSIGN_OPTION_LETTERS": {
      const question = state.questions[action.questionId];
      if (!question) return state;
      const selected = new Set(action.assetIds);
      // 按 bbox.y **升序**（客户端百分比坐标原点在左上，升序即视觉上的从上到下）分配
      // A/B/C/D……与 `pdf/groupOptions.ts` 以及 docs/plan/10 §3.7「按 bbox.y 升序排序」
      // 一致（08b §4.4 表格里的 y 是 PDF 原生「原点左下」坐标，视觉自上而下对应 y 降序，
      // 换算到这里的左上百分比坐标后就是升序）。
      const ordered = question.assets
        .filter((asset) => selected.has(asset.id))
        .slice()
        .sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x || (a.id < b.id ? -1 : 1));
      // **这条规则归 reducer，不归调用方（AssetGallery 等）**：字母的最终归属是题目数据本身，
      // 「同一字母不能绑两张」（验收 43）必须对**每一个**入口生效——画廊的「重建」、将来的
      // 批量接口/导入流程都要过这一关。把去重放在组件里就变成每个入口各写一份、迟早漂移的
      // 第二份规则；组件只决定「选了哪几张」，字母怎么排由这里说了算。
      //
      // 占用集合只收**不在本次选中集合里**的选项资产：选中资产自己的当前键正被整体重排，
      // 不构成对自己的占用；而未被选中的选项图保留它们的字母，重建绝不能与它们撞车——否则
      // 一次部分勾选（未选中的 A + 两张选中图）会让两张选中图拿到 A、B，产出两张同字母的图。
      const blocked = new Set<string>();
      for (const asset of question.assets) {
        if (selected.has(asset.id)) continue;
        if (asset.role === "option" && asset.optionKey) blocked.add(asset.optionKey);
      }
      const letters = new Map<string, string>();
      let cursor = 0;
      ordered.forEach((asset) => {
        // 跳过已被未选中选项图占用的字母；A~H 用尽后按原样退化为数字编号。
        while (cursor < OPTION_LETTERS.length && blocked.has(OPTION_LETTERS[cursor]!)) cursor += 1;
        letters.set(
          asset.id,
          cursor < OPTION_LETTERS.length ? OPTION_LETTERS[cursor]! : String(cursor + 1),
        );
        cursor += 1;
      });
      const assets = question.assets.map((asset) => {
        const letter = letters.get(asset.id);
        return letter ? { ...asset, role: "option" as const, optionKey: letter } : asset;
      });
      return editQuestion(state, question.id, (current) => ({ ...current, assets }));
    }

    case "UNGROUP_ASSET": {
      const question = state.questions[action.questionId];
      if (!question) return state;
      if (!question.assets.some((asset) => asset.id === action.assetId)) return state;
      const assets = question.assets.map((asset) =>
        asset.id === action.assetId ? { ...asset, role: "question" as const, optionKey: null } : asset,
      );
      return editQuestion(state, question.id, (current) => ({ ...current, assets }));
    }

    case "REMOVE_ASSET": {
      const question = state.questions[action.questionId];
      if (!question) return state;
      if (!question.assets.some((asset) => asset.id === action.assetId)) return state;
      const assets = question.assets.filter((asset) => asset.id !== action.assetId);
      const removingSelected = state.selectedAssetId === action.assetId;
      const fallback = assets[0];
      return withState(state, {
        questions: replaceQuestion(state, question.id, { ...question, assets }),
        dirtyQuestionIds: addId(state.dirtyQuestionIds, question.id),
        saveState: IDLE_SAVE,
        selectedAssetId: removingSelected ? (fallback?.id ?? null) : state.selectedAssetId,
        boxMode: removingSelected && !fallback ? "region" : state.boxMode,
        currentPage: removingSelected && fallback?.page != null ? fallback.page : state.currentPage,
      });
    }

    // ----- 键盘删除 ------------------------------------------------------

    case "DELETE_SELECTED": {
      const questionId = state.selectedQuestionId;
      if (!questionId) return state;
      // 资产选中优先删资产，否则删当前页的题目框——与旧 keydown 处理器分支一致。
      if (state.boxMode === "asset" && state.selectedAssetId) {
        return reviewReducer(state, {
          type: "REMOVE_ASSET",
          questionId,
          assetId: state.selectedAssetId,
        });
      }
      return reviewReducer(state, {
        type: "REMOVE_REGION",
        questionId,
        pageNumber: state.currentPage,
      });
    }

    // ----- 字段编辑 ------------------------------------------------------

    case "PATCH_QUESTION_FIELD": {
      const question = state.questions[action.questionId];
      if (!question) return state;
      const { field, value } = action;
      switch (field) {
        case "type": {
          const type = value as ReviewQuestionType;
          const options =
            type === "single" || type === "multiple"
              ? question.options && question.options.length
                ? question.options
                : defaultQuestionOptions()
              : [];
          return editQuestion(state, question.id, (current) => ({ ...current, type, options }));
        }
        case "options":
          return editQuestion(state, question.id, (current) => ({
            ...current,
            options: (value as ReviewQuestionOption[] | null) ?? null,
          }));
        case "score": {
          const score = Number(value);
          return editQuestion(state, question.id, (current) => ({
            ...current,
            score: Number.isFinite(score) ? score : 0,
          }));
        }
        case "number":
          return editQuestion(state, question.id, (current) => ({
            ...current,
            number: value == null ? current.number : String(value),
          }));
        case "stem":
          return editQuestion(state, question.id, (current) => ({
            ...current,
            stem: value == null ? "" : String(value),
          }));
        case "answer":
          return editQuestion(state, question.id, (current) => ({
            ...current,
            answer: value == null ? "" : String(value),
          }));
        case "analysis":
          return editQuestion(state, question.id, (current) => ({
            ...current,
            analysis: value == null ? "" : String(value),
          }));
        case "status": {
          const status = value as ReviewQuestionStatus;
          return editQuestion(state, question.id, (current) => ({
            ...current,
            status,
            // 服务端在 status 变为 `approved` 时同步清 `needs_human_review`（0002 迁移的互斥约束：
            // 一题不可能既已入库又"待人工核查"），本地镜像这一步——否则重取回来之前编辑器头上
            // 还写着「需人工核查」，而题目其实已经入库了。
            needsHumanReview: status === "approved" ? false : current.needsHumanReview,
          }));
        }
        default:
          return state;
      }
    }

    case "ADD_TAG": {
      const question = state.questions[action.questionId];
      if (!question || question.tags.includes(action.tag)) return state;
      return editQuestion(state, question.id, (current) => ({
        ...current,
        tags: [...current.tags, action.tag],
      }));
    }

    case "REMOVE_TAG": {
      const question = state.questions[action.questionId];
      if (!question || !question.tags.includes(action.tag)) return state;
      return editQuestion(state, question.id, (current) => ({
        ...current,
        tags: current.tags.filter((tag) => tag !== action.tag),
      }));
    }

    case "SET_TAG_CATALOG":
      return withState(state, { tagCatalog: [...action.entries] });

    // ----- 脏追踪 --------------------------------------------------------

    case "MARK_QUESTION_DIRTY":
      if (!state.questions[action.questionId]) return state;
      return withState(state, {
        dirtyQuestionIds: addId(state.dirtyQuestionIds, action.questionId),
        saveState: IDLE_SAVE,
      });

    case "CLEAR_DIRTY_FLAGS":
      return withState(state, {
        dirtyQuestionIds: removeIds(state.dirtyQuestionIds, action.questionIds),
        adjustedQuestionIds: removeIds(state.adjustedQuestionIds, action.questionIds),
      });

    // ----- 双路差异处理 --------------------------------------------------

    case "RESOLVE_CONFLICT_FIELD": {
      const question = state.questions[action.questionId];
      if (!question) return state;
      const entry = question.fieldDiffs.find(
        (diff) => diff.field === action.field && diff.resolution === null,
      );
      if (!entry) return state;
      const value =
        action.resolution === "text"
          ? entry.textValue
          : action.resolution === "vision"
            ? entry.visionValue
            : action.value;
      const fieldDiffs = question.fieldDiffs.map((diff) =>
        diff === entry ? { ...diff, resolution: action.resolution } : diff,
      );
      let next: ReviewQuestion = {
        ...question,
        fieldDiffs,
        // 教师逐条显式裁决：无法自动写回的字段（`applyFieldResolution` 返回 null）只记
        // resolution，正文不动——`?? {}` 让这条路径的行为与改动前完全一致。
        ...(applyFieldResolution(question, action.field, value) ?? {}),
      };
      // 全部差异项都处理完 → 该题降为 both_agree（docs/plan/10 §3.2）。
      if (fieldDiffs.every((diff) => diff.resolution !== null)) {
        next = { ...next, consistency: "both_agree" };
      }
      return withState(state, {
        questions: replaceQuestion(state, question.id, next),
        dirtyQuestionIds: addId(state.dirtyQuestionIds, question.id),
        saveState: IDLE_SAVE,
      });
    }

    case "ADOPT_ALL": {
      const source = action.source;
      const questions: Record<string, ReviewQuestion> = { ...state.questions };
      const dirty = new Set(state.dirtyQuestionIds);
      let changed = false;
      for (const id of state.questionOrder) {
        const question = state.questions[id];
        if (!question) continue;
        const pending = question.fieldDiffs.filter((diff) => diff.resolution === null);
        if (pending.length === 0) continue;
        // 只落定**能自动写回**的字段。`images`/`option_count`/`existence`/`section_label`
        // 这类纯服务端维度不在 `applyFieldResolution` 里（docs/rebuild/08b §6.3：位置用 A、
        // 语义用 B），把它们也标成已处理会让题目带着未解决的冲突静默翻成 `both_agree`。
        // 所以这些条目保持 `resolution: null`，题目继续停在冲突态等人工裁决。
        const applicable = pending.filter(
          (entry) =>
            applyFieldResolution(
              question,
              entry.field,
              source === "text" ? entry.textValue : entry.visionValue,
            ) !== null,
        );
        // 这一题一条能落定的都没有 → 完全不动它。
        if (applicable.length === 0) continue;
        const resolvableFields = new Set(applicable.map((entry) => entry.field));
        let next: ReviewQuestion = {
          ...question,
          fieldDiffs: question.fieldDiffs.map((diff) =>
            diff.resolution === null && resolvableFields.has(diff.field)
              ? { ...diff, resolution: source }
              : diff,
          ),
        };
        for (const entry of applicable) {
          const value = source === "text" ? entry.textValue : entry.visionValue;
          next = { ...next, ...(applyFieldResolution(next, entry.field, value) ?? {}) };
        }
        if (next.fieldDiffs.every((diff) => diff.resolution !== null)) {
          next = { ...next, consistency: "both_agree" };
        }
        questions[id] = next;
        dirty.add(id);
        changed = true;
      }
      if (!changed) return state;
      return withState(state, {
        questions,
        dirtyQuestionIds: dirty,
        saveState: IDLE_SAVE,
      });
    }

    // ----- 分节管理 ------------------------------------------------------

    case "RENAME_SECTION": {
      const section = state.sections[action.sectionId];
      if (!section) return state;
      return withState(state, {
        sections: { ...state.sections, [section.id]: { ...section, label: action.label } },
      });
    }

    case "SET_SECTION_SUBJECT": {
      const section = state.sections[action.sectionId];
      if (!section) return state;
      return withState(state, {
        sections: { ...state.sections, [section.id]: { ...section, subject: action.subject } },
      });
    }

    case "TOGGLE_SECTION_QUESTION_FLAG": {
      const section = state.sections[action.sectionId];
      if (!section) return state;
      // 客户端在该节仍有题目时直接拒绝开启「非题目节」（docs/plan/10 §3.2/§3.6）。
      if (action.isQuestionSection && sectionHasQuestions(state, section.id)) return state;
      return withState(state, {
        sections: {
          ...state.sections,
          [section.id]: { ...section, isQuestionSection: action.isQuestionSection },
        },
      });
    }

    case "MOVE_QUESTION_TO_SECTION": {
      const question = state.questions[action.questionId];
      const section = state.sections[action.sectionId];
      if (!question || !section || question.sectionId === action.sectionId) return state;
      // 刻意不做任何客户端题号冲突预检：服务端的 (document, section, number) 唯一约束
      // 是权威，409 由组件内联展示（docs/plan/10 §3.2）。
      return withState(state, {
        questions: replaceQuestion(state, question.id, { ...question, sectionId: section.id }),
      });
    }

    // ----- 保存 / 批量操作生命周期 --------------------------------------

    case "SET_SAVE_STATE":
      return withState(state, {
        saveState: { status: action.status, message: action.message ?? "" },
      });

    case "BULK_STARTED":
      return withState(state, { bulk: { ...state.bulk, action: action.action } });

    case "BULK_SUCCEEDED": {
      if (action.action === "approve_without_review") {
        const questions: Record<string, ReviewQuestion> = {};
        for (const id of state.questionOrder) {
          const question = state.questions[id];
          if (!question) continue;
          questions[id] =
            question.status === "pending" && !question.needsHumanReview
              ? { ...question, status: "approved" }
              : question;
        }
        const extra = action.reviewRequired
          ? `；另有 ${action.reviewRequired} 道需要人工核查`
          : "";
        return withState(state, {
          questions,
          bulk: {
            action: null,
            showUnapprovedSummary: true,
            notice: `已入库 ${action.changed} 道模型明确判定无需核查的题目${extra}`,
          },
        });
      }
      if (action.action === "approve_all") {
        // 「全部标记为已入库」——**不管模型怎么判**，把当前加载的每一道没入库的题都翻成
        // `approved`（并镜像服务端的 `needsHumanReview:false`，见 `PATCH_QUESTION_FIELD` 的注）。
        // 与 `approve_without_review` 的区别正在这里：后者只挑 `pending && !needsHumanReview`。
        const questions: Record<string, ReviewQuestion> = {};
        for (const id of state.questionOrder) {
          const question = state.questions[id];
          if (!question) continue;
          questions[id] =
            question.status === "approved"
              ? question
              : { ...question, status: "approved", needsHumanReview: false };
        }
        return withState(state, {
          questions,
          bulk: {
            action: null,
            showUnapprovedSummary: false,
            notice: `已将 ${action.changed} 道题标记为已入库`,
          },
        });
      }
      const questions: Record<string, ReviewQuestion> = {};
      for (const id of state.questionOrder) {
        const question = state.questions[id];
        if (!question) continue;
        questions[id] = question.status === "approved" ? { ...question, status: "pending" } : question;
      }
      return withState(state, {
        questions,
        bulk: {
          action: null,
          showUnapprovedSummary: false,
          notice: `已将 ${action.changed} 道题移出题库，题目和框选仍保留`,
        },
      });
    }
    case "BULK_FAILED":
      return withState(state, {
        bulk: { ...state.bulk, action: null },
        saveState: { status: "error", message: action.message },
      });

    // ----- 文档元信息 ----------------------------------------------------

    case "SET_DOCUMENT_META_FIELD":
      return withState(state, {
        documentMetaDraft: { ...state.documentMetaDraft, [action.field]: action.value },
      });

    case "SET_DOCUMENT_META_RESULT":
      return withState(state, { documentMetaMessage: action.message });

    // ----- 答案导入 ------------------------------------------------------

    case "ANSWER_IMPORT_STARTED":
      return withState(state, {
        answerImport: { ...EMPTY_ANSWER_IMPORT, importing: true, message: "正在准备答案页…" },
      });

    case "ANSWER_IMPORT_BATCH": {
      const questions: Record<string, ReviewQuestion> = { ...state.questions };
      for (const match of action.matches ?? []) {
        const question = questions[match.questionId];
        if (!question) continue;
        questions[match.questionId] = {
          ...question,
          answer: match.answer ? match.answer : question.answer,
          analysis: match.analysis ? match.analysis : question.analysis,
        };
      }
      const previous = state.answerImport;
      return withState(state, {
        questions,
        answerImport: {
          importing: true,
          message: action.message,
          // 未匹配/低置信度跨批累积（旧实现用 warningParts 累积），缺号取最后一批的结论。
          unknownNumbers: action.unknownNumbers
            ? Array.from(new Set([...previous.unknownNumbers, ...action.unknownNumbers]))
            : previous.unknownNumbers,
          lowConfidenceNumbers: action.lowConfidenceNumbers
            ? Array.from(new Set([...previous.lowConfidenceNumbers, ...action.lowConfidenceNumbers]))
            : previous.lowConfidenceNumbers,
          missingNumbers: action.missingNumbers ?? previous.missingNumbers,
        },
      });
    }

    case "ANSWER_IMPORT_FINISHED":
      return withState(state, {
        answerImport: { ...state.answerImport, importing: false, message: action.message },
      });

    // ----- 单题重识别 ----------------------------------------------------

    case "REEXTRACT_STARTED":
      if (!state.questions[action.questionId]) return state;
      return withState(state, { reextract: { questionId: action.questionId }, saveState: IDLE_SAVE });

    case "REEXTRACT_FINISHED": {
      if (action.error) {
        return withState(state, {
          reextract: { questionId: null },
          saveState: { status: "error", message: action.error },
        });
      }
      const question = state.questions[action.questionId];
      if (!question) return withState(state, { reextract: { questionId: null } });
      const patch = action.patch ?? {};
      const primary = question.regions[0];
      const needsHumanReview = patch.needsHumanReview ?? question.needsHumanReview;
      const next: ReviewQuestion = {
        ...question,
        ...patch,
        answer: patch.answer ? patch.answer : question.answer,
        analysis: patch.analysis ? patch.analysis : question.analysis,
        tags: patch.tags ? Array.from(new Set([...question.tags, ...patch.tags])) : question.tags,
        page: primary?.pageNumber ?? question.page,
        bbox: primary?.bbox ?? question.bbox,
        status: needsHumanReview ? "needs_attention" : "pending",
      };
      return withState(state, {
        questions: replaceQuestion(state, question.id, next),
        dirtyQuestionIds: removeIds(state.dirtyQuestionIds, [question.id]),
        adjustedQuestionIds: removeIds(state.adjustedQuestionIds, [question.id]),
        reextract: { questionId: null },
      });
    }

    // ----- 就绪错误 ------------------------------------------------------

    case "SET_API_ERROR":
      return withState(state, { lastApiError: action.error });

    default:
      return state;
  }
}

// ---------------------------------------------------------------------------
// 纯选择器
// ---------------------------------------------------------------------------

/**
 * 按分节分组（顺序即 `sectionOrder`，节内顺序即 `questionOrder`）。空节也会出现——
 * 左侧列表要能显示一个刚被清空、但教师还想往里移题的分节。
 */
export function questionsBySection(
  state: ReviewState,
): Array<{ section: ReviewSection; questions: ReviewQuestion[] }> {
  const groups: Array<{ section: ReviewSection; questions: ReviewQuestion[] }> = [];
  for (const sectionId of state.sectionOrder) {
    const section = state.sections[sectionId];
    if (!section) continue;
    const questions: ReviewQuestion[] = [];
    for (const questionId of state.questionOrder) {
      const question = state.questions[questionId];
      if (question && question.sectionId === sectionId) questions.push(question);
    }
    groups.push({ section, questions });
  }
  return groups;
}

const CONSISTENCY_RANK: Record<string, number> = {
  conflict: 0,
  vision_only: 1,
  text_only: 2,
  vision_single: 3,
  both_agree: 5,
};

/** 无 variant 行（人工补题等）——需要人工确认，排在 both_agree 之前。 */
const NO_CONSISTENCY_RANK = 4;

/** 数值越小的越该先看；`both_agree`（5）最后。顺序见 docs/rebuild/10 §2.4b。 */
export function consistencyRank(consistency: ExtractionConsistency | null): number {
  if (!consistency) return NO_CONSISTENCY_RANK;
  return CONSISTENCY_RANK[consistency] ?? NO_CONSISTENCY_RANK;
}

/**
 * 题目列表排序（docs/rebuild/10 §2.4b）：`conflict` 最前，`both_agree` 最后。
 * 同档按题号（数值优先）再按 id 稳定排序，保证 UI 不会因为对象顺序抖动。
 */
export function sortQuestionsByConsistency(
  questions: readonly ReviewQuestion[],
): ReviewQuestion[] {
  return [...questions].sort((a, b) => {
    const byConsistency = consistencyRank(a.consistency) - consistencyRank(b.consistency);
    if (byConsistency !== 0) return byConsistency;
    const byNumber = compareQuestionNumbers(a.number, b.number);
    if (byNumber !== 0) return byNumber;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export interface ConsistencyCounts {
  conflict: number;
  vision_only: number;
  text_only: number;
  vision_single: number;
  both_agree: number;
  /** 无 variant 行（人工补题/旧数据）的题数。 */
  none: number;
  total: number;
}

/** 状态条用的按等级计数（docs/rebuild/10 §2.4b 的 `68 题 · 冲突 6 · 仅视觉 15 …`）。 */
export function consistencyCounts(questions: readonly ReviewQuestion[]): ConsistencyCounts {
  const counts: ConsistencyCounts = {
    conflict: 0,
    vision_only: 0,
    text_only: 0,
    vision_single: 0,
    both_agree: 0,
    none: 0,
    total: questions.length,
  };
  for (const question of questions) {
    const key = question.consistency;
    if (key == null) counts.none += 1;
    else counts[key] += 1;
  }
  return counts;
}

/**
 * 新增分段（跨页题目）时的默认框——旧 `addQuestionRegion` 的三分支逻辑，重写成纯函数
 * （docs/plan/10 §3.2/§3.3）：
 *
 * - 该题还没有任何分段 → 页面中上部一个常规框
 * - 往**首段之前**扩展 → 落在页面下半部（视觉上接在上一页内容之后）
 * - 往末尾之后扩展 → 落在页面顶部（接续上一页结尾）
 */
export function defaultRegionBBox(
  regions: readonly { pageNumber: number }[],
  pageNumber: number,
): BBox {
  if (regions.length === 0) return { x: 8, y: 8, width: 84, height: 36 };
  const firstPage = Math.min(...regions.map((region) => region.pageNumber));
  if (pageNumber < firstPage) return { x: 8, y: 55, width: 84, height: 38 };
  return { x: 8, y: 6, width: 84, height: 42 };
}

/** 某一页上**所有**题目的资产（页面叠层要把它们全画出来）。 */
export function assetsForPage(state: ReviewState, pageNumber: number): ReviewAsset[] {
  const assets: ReviewAsset[] = [];
  for (const questionId of state.questionOrder) {
    const question = state.questions[questionId];
    if (!question) continue;
    for (const asset of question.assets) {
      if (asset.page === pageNumber) assets.push(asset);
    }
  }
  return assets;
}

/** 该题尚未处理的差异行（`DiffPanel` 只展开这些，已一致的折叠）。 */
export function unresolvedFieldDiffs(question: ReviewQuestion): FieldDiffEntry[] {
  return question.fieldDiffs.filter((diff) => diff.resolution === null);
}
