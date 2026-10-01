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
 * 10e（docs/rebuild/10e §四）加了三样东西：待绑定图片（`looseImages` + `SELECT_LOOSE_IMAGE` /
 * `APPLY_SERVER_LOOSE_IMAGE`）、可编辑的答案区（`boxMode = "answer"` + `PATCH_ANSWER_BOX` 等），以及一条新的空操作
 * 规则：**几何没变的 `PATCH_BOX` / `PATCH_ANSWER_BOX` 返回原 state**——不标脏、不把自动框翻成 manual。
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
/**
 * 框选的来源（docs/rebuild/10d §1.2）：`auto_text` 由路径 A 的文字层位置生成，`auto_vision` 是扫描件上
 * 模型估算的框（审核台画虚线，只用于核对），`manual` 是教师画的/改过的（`PUT regions` 一律写 manual）。
 */
export type ReviewRegionSource = Schemas["RegionSource"];
/**
 * 漏题检查的一条诊断（docs/rebuild/10d §1.3）。**业务代码只按 `kind` 分支**，展示文案由前端用
 * kind + 字段拼（`text` 是触发诊断的那一行原文，只作证据呈现）。
 */
export type ReviewDiagnostic = Schemas["ReviewDiagnosticOut"];
export type ReviewDiagnosticKind = ReviewDiagnostic["kind"];
/** 题上一枚标签是谁挂的（10d §四）：`ai`＝识题后的分类调用按置信度 ≥ 0.7 直接挂上的。 */
export type ReviewTagSource = Schemas["TagSource"];
/** 「AI 建议」标签：置信度不够、没有直接挂上，等教师采纳或忽略（10d §四）。 */
export type ReviewTagSuggestion = Schemas["TagSuggestionOut"];
/** 共用材料（10d §三）线上形状——`POST/PATCH /documents/{id}/materials…` 的回执也是它。 */
export type WireMaterial = Schemas["MaterialOut"];
export type ReviewMaterialOrigin = Schemas["MaterialOrigin"];
/**
 * 待绑定图片（10e §三，决策 31~33、37）线上形状——`POST …/loose-images/{id}/bind|rebind|ignore|unbind` 的回执也是它。
 * 三种状态都下发：`pending` 要教师处理（阻断入库），`bound`/`ignored` 可撤销。
 */
export type WireLooseImage = Schemas["LooseImageOut"];
export type ReviewLooseImageStatus = Schemas["LooseImageStatus"];
export type ReviewLooseImageReason = Schemas["LooseImageReason"];
export type ReviewLooseImageCandidate = Schemas["LooseImageCandidateOut"];
export type WireAnswerRegion = Schemas["AnswerRegionOut"];
/**
 * 同一道题合并显示（10f §4.5，决策 42/43）。11 阶段把题库筛选里的「来源」选项改名为 `BankSourceDocumentOut`（R24），
 * 这个模型回到短名。`PATCH /questions`、`POST …/merge/*` 的回执是 `QuestionOut`（没有 `mergeTarget`）。
 */
export type ReviewQuestionSource = Schemas["QuestionSourceOut"];
export type ReviewQuestionMerge = Schemas["QuestionMergeOut"];
export type ReviewMergeTarget = Schemas["MergeTargetOut"];
export type WireQuestion = Schemas["QuestionOut"];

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
  /**
   * 来源。本地一旦改动这道题的框选（拖动/缩放/增删分段），整道题的框都翻成 `manual`——与服务端
   * 「`PUT regions` 写入的一律是 manual」对齐，保存前后画面不跳（虚线的估算框被拖过就是教师的框了）。
   */
  source: ReviewRegionSource;
}

/**
 * 答案区（「正确答案」+「答案解析」）—— `QuestionReviewOut.answerRegions`。
 *
 * 10e（决策 35）起它落库（`question_regions.part = answer`），选中题的答案区与题框同一套交互：拖动、缩放、
 * 数字微调（`PATCH_ANSWER_BOX`），增删（`ADD_ANSWER_REGION`/`REMOVE_ANSWER_REGION`），保存时
 * `PUT /questions/{id}/regions {part: "answer"}` 整段替换。一题一页至多一块（唯一约束
 * `(question_id, page_number, part)`），所以动作都按 `pageNumber` 定位。
 */
export interface ReviewAnswerRegion {
  /** 本地 id（`answer:{questionId}:{pageNumber}`）——线上的答案区没有 id；只作 React key 与拖拽目标的审计。 */
  id: string;
  pageNumber: number;
  bbox: BBox;
  /** 来源；本地改过这道题的答案区后整段翻成 `manual`（与服务端「PUT 写入的一律是 manual」对齐）。 */
  source: ReviewRegionSource;
}

/** 共用材料在原卷上的一段框（只读）。 */
export interface ReviewMaterialRegion {
  pageNumber: number;
  bbox: BBox;
}

/** 共用材料的一张图（10e 决策 34：`material_assets`，目前只由「待绑定图片 → 绑成材料的图」产生）。 */
export interface ReviewMaterialAsset {
  id: string;
  pageNumber: number;
  bbox: BBox;
  /** 现场签发的预签名 URL；本地乐观插入（绑定回执还没重取回来）时为 `null`。 */
  url: string | null;
}

/**
 * 一张待绑定图片（10e §四.1）：空档里位置不确定、没有自动归属任何一题的图。
 *
 * `candidates` 在 hydrate 时排好：「下一题」（`after`）在前、「上一题」（`before`）在后；`suggested` 只是
 * 「推荐」标记。绑定面板是勾选清单，默认勾「下一题 + 再下一题」（决策 32 修订，`looseImageDefaultSelection`），
 * 点「绑定」才生效；勾 ≥ 2 题由服务端落成共用材料的图（决策 37）。`bound` 时 `boundAssetId` 是绑定建出的
 * 那张图——题目编辑器 / 材料面板据它给那张图挂「解除绑定」，页面上点它回到绑定面板改绑。
 */
export interface ReviewLooseImage {
  id: string;
  pageNumber: number;
  bbox: BBox;
  status: ReviewLooseImageStatus;
  reason: ReviewLooseImageReason;
  candidates: ReviewLooseImageCandidate[];
  boundQuestionId: string | null;
  boundMaterialId: string | null;
  boundAssetId: string | null;
}

/**
 * 页面上「当前编辑对象」的种类：题框（region）、选中的题图（asset）、选中的答案区（answer，10e）。
 * `Delete` 与数字微调都按它决定作用在哪个框上。
 */
export type ReviewBoxMode = "region" | "asset" | "answer";

/**
 * 左侧列表的筛选（docs/rebuild/10d §二.5）：
 *
 * - `all` 全部；
 * - `pending` 待审＝还没通过（`status !== "approved"`，含冲突题——与状态条「待审 N（冲突 …）」同口径）；
 * - `conflict` 冲突＝`consistency === "conflict"`（逐字段裁决完会降为 `both_agree`，随之移出）；
 * - `diagnosed` 有诊断＝被某条 `diagnostics[].questionId` 引用的题。
 *
 * 放进 reducer 而不是列表组件的局部 state：键盘切题（`ReviewPage` 唯一的 keydown 监听）要在
 * **筛选后的列表顺序**里走，两边必须读同一份筛选值。
 */
export type QuestionListFilter = "all" | "pending" | "conflict" | "diagnosed";

/**
 * 一则共用材料（10d §三）：几道题共用的一段正文（阅读材料、实验情境……）+ 它在原卷上的框 + 按
 * `material_order` 排好的成员题。**列表的分组以 `questionIds` 为准**（不是逐题的 `materialId`）：
 * 材料的增删改都是立即落库、服务端回执直接替换这一份，而脏题在 MERGE 时保留本地版本——拿逐题字段
 * 分组，一道正在编辑的题就会停在旧的分组里。
 */
export interface ReviewMaterial {
  id: string;
  sectionId: string;
  ordinal: number;
  content: string;
  pageNumber: number;
  /** 原卷上的框（只读，按页排好）；没有框时定位退回 `pageNumber` 页首。 */
  regions: ReviewMaterialRegion[];
  origin: ReviewMaterialOrigin;
  /** 成员题 id，顺序即 `material_order`。 */
  questionIds: string[];
  /** 材料的图（10e），按页、自上而下排好；旧服务端不给＝没有。 */
  assets: ReviewMaterialAsset[];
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
  /** 答案区（按页排好，一页至多一块）；没有文字层或没有答案标签、且教师也没画过时为空。 */
  answerRegions: ReviewAnswerRegion[];
  assets: ReviewAsset[];
  /** 标签名列表——旧审核台全程按名字处理（`active.tags.includes(tag)`）。 */
  tags: string[];
  /**
   * `tags` 里由分类调用自动挂上的那几枚（`TagOut.source === "ai"`）——编辑器给它们加「AI」角标。
   * 单独一个名字数组而不是把 `tags` 改成对象：`tags` 按名字处理的路径（挂/摘/重识别合并/PUT 整体替换）
   * 全都不用动。教师摘掉一枚 AI 标签后它从这里一并消失；再挂回来就是教师挂的（manual）。
   */
  aiTagNames: string[];
  /** 「AI 建议」（按置信度降序），采纳/忽略后逐条移除。 */
  tagSuggestions: ReviewTagSuggestion[];
  /** 所属共用材料（10d §三）；分组以 `ReviewMaterial.questionIds` 为准，这两个字段只作镜像。 */
  materialId: string | null;
  materialOrder: number | null;
  status: ReviewQuestionStatus;
  needsHumanReview: boolean;
  confidence: number;
  consistency: ExtractionConsistency | null;
  fieldDiffs: FieldDiffEntry[];
  /**
   * 同一道题合并显示（10f §六）。四个字段都只镜像服务端：审核台上没有它们的本地编辑态（「不是同一道题」「拆开」
   * 「设为主版本」都是立即落库的请求，回执经 `APPLY_SERVER_QUESTION_MERGE` 落本地），所以 MERGE 对脏题也跟服务端
   * （同材料归属）。
   *
   * - `sources`：不在组里只有自己；在组里是全组，主版本在前。
   * - `merge`：已在题库的合并组里（`null`＝不在）。
   * - `mergeTarget`：还没进题库、入库后会并进题库里已有的那道题（`null`＝不会）。已在组里的题看 `merge`。
   * - `mergeOptOut`：教师点过「不是同一道题 / 拆开」，以后不再自动合并。
   */
  sources: ReviewQuestionSource[];
  merge: ReviewQuestionMerge | null;
  mergeTarget: ReviewMergeTarget | null;
  mergeOptOut: boolean;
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
  /**
   * 「学科待确认」（10d §四）：分类调用判的学科与路径 A 的候选不一致。服务端在教师 PATCH `subject` 时
   * 清掉它；本地只镜像服务端给的值（`SET_SECTION_SUBJECT_REVIEW`），不自己推断。
   */
  subjectNeedsReview: boolean;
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
  /** 10e：`answer`＝拖的是选中题在这一页的答案区（按 `pageNumber` 定位，与 region 同理）。 */
  targetKind: "region" | "asset" | "answer";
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

export interface AdoptNotice {
  seq: number;
  source: "text" | "vision";
  /** 有差异被落定的题数 / 落定的差异条数（含只记录裁决、不改正文的结构性维度）。 */
  questions: number;
  fields: number;
}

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
  /** 漏题检查的诊断（`DocumentReviewOut.diagnostics`，旧服务端不给时为空）。节内缺号不在这里，走 `sectionGaps`。 */
  diagnostics: ReviewDiagnostic[];
  /** 共用材料（10d §三），按 id 建 map；顺序＝分节顺序 × 节内 `ordinal`。 */
  materials: Record<string, ReviewMaterial>;
  materialOrder: string[];
  /** 待绑定图片（10e §四.1），三种状态都在；顺序＝页码 × 自上而下。 */
  looseImages: Record<string, ReviewLooseImage>;
  looseImageOrder: string[];
  reviewReady: boolean;
  integrityFailure: ReviewIntegrityFailure | null;
  stats: ReviewStats;
  tagCatalog: TagCatalogEntry[];

  // 视图状态
  /** 左侧列表的筛选——MERGE 保留，HYDRATE 回到 `all`。 */
  listFilter: QuestionListFilter;
  selectedQuestionId: string | null;
  /**
   * 选中的共用材料（点了列表里的材料头 / 页面上的蓝框）。非空时右栏显示材料编辑面板而不是题目编辑器；
   * 选中任何一道题（`SELECT_QUESTION`/`SELECT_ASSET`）都会把它清掉。`selectedQuestionId` 不随之改变。
   */
  selectedMaterialId: string | null;
  /**
   * 打开了绑定面板的待绑定图片（点了页面上的橙色虚线框 / 漏题检查条里的一条，10e §四.1）。非空时右栏显示
   * 绑定面板；选中任何一道题 / 一则材料都会把它清掉，`selectedQuestionId` 不随之改变。
   */
  selectedLooseImageId: string | null;
  currentPage: number;
  /** 55~120，步长 8（docs/rebuild/10 §2.3）。reducer 只钳边界，步进由调用方 ±8。 */
  zoom: number;
  boxMode: ReviewBoxMode;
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
  /**
   * 最近一次「采纳全部…」的结果。`seq` 每次派发 `ADOPT_ALL` 都 +1（哪怕什么都没采纳到），
   * 容器据此弹一条提示——批量采纳只改草稿、没有网络往返，没有这条提示教师看不到任何反应。
   */
  adoptNotice: AdoptNotice | null;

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
  | { type: "SELECT_MATERIAL"; materialId: string | null }
  /** 用服务端回执（建 / 改材料）覆盖一则材料，并同步成员题的 `materialId`/`materialOrder`。不标脏。 */
  | { type: "APPLY_SERVER_MATERIAL"; material: WireMaterial }
  /** 材料被拆开（`DELETE` 成功）：删掉它，成员题回到普通题。不标脏。 */
  | { type: "REMOVE_MATERIAL"; materialId: string }
  /** 打开 / 关闭一张待绑定图片的绑定面板（10e §四.1）。 */
  | { type: "SELECT_LOOSE_IMAGE"; looseImageId: string | null }
  /**
   * 用绑定 / 忽略 / 撤销的服务端回执覆盖一张待绑定图片，并把绑定建出（或删掉）的那张图同步到归属的题 / 材料上
   * （题图在重取回来之前先乐观插入一张没有 URL 的）。不标脏：回执就是已经落库的权威状态。
   */
  | { type: "APPLY_SERVER_LOOSE_IMAGE"; looseImage: WireLooseImage }
  /**
   * 10f §六：「不是同一道题 / 拆开 / 设为主版本」的回执（`QuestionOut`）落本地——只改这道题的 `sources` / `merge` /
   * `mergeOptOut`，不标脏、不动选中项。回执里没有 `mergeTarget`：标了不合并、或已经在组里时清掉它，否则原样保留。
   */
  | { type: "APPLY_SERVER_QUESTION_MERGE"; question: WireQuestion }
  | { type: "SET_BOX_MODE"; mode: ReviewBoxMode }
  | { type: "SET_CURRENT_PAGE"; pageNumber: number }
  | { type: "SET_ZOOM"; zoom: number }
  | { type: "SET_LIST_FILTER"; filter: QuestionListFilter }
  // 拖拽生命周期（指针拖拽与数值输入共用 PATCH_BOX）
  | { type: "START_DRAG"; drag: DragState }
  | { type: "PATCH_BOX"; box: BBox }
  | { type: "END_DRAG" }
  // region 管理
  | { type: "ADD_REGION"; questionId: string; pageNumber: number }
  | { type: "REMOVE_REGION"; questionId: string; pageNumber: number }
  // 答案区（10e §四.4，决策 35）：与题框同一套交互，拖拽与数字输入共用 PATCH_ANSWER_BOX
  /** 选中一道题在某页的答案区（`boxMode = "answer"`）——`Delete` 与数字微调随之作用在它上面。 */
  | { type: "SELECT_ANSWER_BOX"; questionId: string; pageNumber: number }
  | { type: "PATCH_ANSWER_BOX"; questionId: string; pageNumber: number; box: BBox }
  /** 「添加答案区」：`pageNumber` 缺省＝题框最后一段所在页（答案接在题面之后）。 */
  | { type: "ADD_ANSWER_REGION"; questionId: string; pageNumber?: number }
  | { type: "REMOVE_ANSWER_REGION"; questionId: string; pageNumber: number }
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
  /**
   * 用服务端回执**替换**一题的标签（采纳「AI 建议」的回执＝落定后的整题标签）。不标脏：回执就是
   * 已经落库的权威状态，没有什么要再保存的。
   */
  | { type: "APPLY_SERVER_TAGS"; questionId: string; tags: ReviewTag[] }
  /** 采纳/忽略之后把这条「AI 建议」从题上移掉（不标脏，服务端已经删了）。 */
  | { type: "REMOVE_TAG_SUGGESTION"; questionId: string; suggestionId: string }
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
  /** 镜像服务端 PATCH 回执里的「学科待确认」（教师改过/确认过学科后服务端会清掉它）。 */
  | { type: "SET_SECTION_SUBJECT_REVIEW"; sectionId: string; subjectNeedsReview: boolean }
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

/**
 * 本地改了框选 → 整道题的框都算教师的（`manual`）。服务端的 `PUT /questions/{id}/regions` 本来就把
 * 写入的每一段都记成 manual（10d §1.2），这里提前镜像，保存前后画面一致。已经是 manual 的段保持原对象。
 */
function asManualRegions<T extends { source: ReviewRegionSource }>(regions: readonly T[]): T[] {
  return regions.map((region) => (region.source === "manual" ? region : { ...region, source: "manual" }));
}

/**
 * 百分比坐标的浮点比较容差：服务端可能把 bbox 规整到两位小数，1e-6 足够区分真改动与浮点噪声。
 * 框的「改没改」只有这一处判据——reducer 的空操作判断与保存编排（`ReviewPage` 的差异清单）共用它。
 */
const BOX_EPSILON = 1e-6;

export function sameBBox(a: BBox, b: BBox): boolean {
  return (
    Math.abs(a.x - b.x) <= BOX_EPSILON &&
    Math.abs(a.y - b.y) <= BOX_EPSILON &&
    Math.abs(a.width - b.width) <= BOX_EPSILON &&
    Math.abs(a.height - b.height) <= BOX_EPSILON
  );
}

/**
 * 两组「一页至多一块」的框几何是否相同：**按页码对齐**比，只看 `pageNumber` + `bbox`。
 *
 * 不比 id（本地新建的是 `local:…`、服务端回的是 uuid，拿 id 比会让每次重取都「看起来变了」）、不比数组顺序
 * （服务端按 `position` 回、本地按页码排，同一组框换个顺序不是改动）、不比 `source`（第一次拖动会把整题翻成
 * manual，但真要落库的只有几何）。题框与答案区都用它——保存时差异清单为空的 part 一律不 PUT。
 */
export function sameBoxesByPage(
  current: readonly { pageNumber: number; bbox: BBox }[],
  base: readonly { pageNumber: number; bbox: BBox }[],
): boolean {
  if (current.length !== base.length) return false;
  const byPage = new Map(base.map((item) => [item.pageNumber, item.bbox]));
  if (byPage.size !== base.length) {
    // 同页多块（唯一约束下不会出现）：退回逐下标比，至少不把一组没动过的框判成「改了」。
    return current.every((item, index) => {
      const other = base[index];
      return other !== undefined && other.pageNumber === item.pageNumber && sameBBox(item.bbox, other.bbox);
    });
  }
  return current.every((item) => {
    const other = byPage.get(item.pageNumber);
    return other !== undefined && sameBBox(item.bbox, other);
  });
}

/** 答案区的本地 id——一题一页至多一块，按 (题, 页) 就唯一。 */
function answerRegionId(questionId: string, pageNumber: number): string {
  return `answer:${questionId}:${pageNumber}`;
}

function sortAnswerRegions(regions: readonly ReviewAnswerRegion[]): ReviewAnswerRegion[] {
  return [...regions].sort((a, b) => a.pageNumber - b.pageNumber);
}

/** 两个框的外接框（旧文档回退的 `spans` 偶尔同页给两段答案区，合成一块）。 */
function unionBBox(a: BBox, b: BBox): BBox {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
}

/** 材料顺序：分节顺序 × 节内 `ordinal`（`updated` 是刚拿到回执、还没进 state 的那一则）。 */
function sortMaterialOrder(
  state: ReviewState,
  order: readonly string[],
  updated: ReviewMaterial,
): string[] {
  const lookup = (id: string) => (id === updated.id ? updated : state.materials[id]);
  const sectionIndex = (material: ReviewMaterial) => {
    const index = state.sectionOrder.indexOf(material.sectionId);
    return index < 0 ? Number.MAX_SAFE_INTEGER : index;
  };
  return [...order].sort((a, b) => {
    const left = lookup(a);
    const right = lookup(b);
    if (!left || !right) return 0;
    return sectionIndex(left) - sectionIndex(right) || left.ordinal - right.ordinal;
  });
}

function sectionHasQuestions(state: ReviewState, sectionId: string): boolean {
  for (const id of state.questionOrder) {
    if (state.questions[id]?.sectionId === sectionId) return true;
  }
  return false;
}

/** 题号排序：能当数字比的先按数值比（"10" 排在 "9" 之后），否则按字典序。 */
export function compareQuestionNumbers(a: string, b: string): number {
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

/** 页码 → 页 id（解不出为 `null`）。 */
function pageIdFor(state: ReviewState, pageNumber: number): string | null {
  for (const id of state.pageOrder) {
    if (state.pages[id]?.pageNumber === pageNumber) return id;
  }
  return null;
}

/**
 * 待绑定图片绑到题之后、重取回来之前先挂上的那张题图：服务端建的是 `role = question` 的页图裁剪
 * （`rendered_crop`，10e §三），框就是图片自己的框。没有 URL（缩略图显示「无预览」），重取后被服务端版本替换。
 */
function looseImageAsset(
  image: ReviewLooseImage,
  assetId: string,
  pageId: string | null,
  position: number,
): ReviewAsset {
  return {
    id: assetId,
    role: "question",
    optionKey: null,
    kind: "figure",
    source: "rendered_crop",
    label: "",
    pageId,
    page: image.pageNumber,
    bbox: { ...image.bbox },
    url: null,
    nativeWidth: null,
    nativeHeight: null,
    position,
    cropKey: null,
    createdAt: "",
  };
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
    // 10d 之前的服务端没有这个字段——当时所有 region 都是教师画的，缺省即 manual（与迁移 0008 的默认值一致）。
    source: region.source ?? "manual",
  };
}

/**
 * 一题的答案区：按页合并成「一页至多一块」（落库的行有唯一约束保证；旧文档回退的变体 `spans` 偶尔同页给两段，
 * 合成外接框）、按页排好。`source` 缺省（10e 之前的服务端）按 `auto_text`——那时答案区只可能来自文字层。
 */
function mapAnswerRegions(questionId: string, wire: readonly WireAnswerRegion[]): ReviewAnswerRegion[] {
  const byPage = new Map<number, ReviewAnswerRegion>();
  for (const region of wire) {
    const existing = byPage.get(region.pageNumber);
    byPage.set(
      region.pageNumber,
      existing
        ? { ...existing, bbox: unionBBox(existing.bbox, region.bbox) }
        : {
            id: answerRegionId(questionId, region.pageNumber),
            pageNumber: region.pageNumber,
            bbox: { ...region.bbox },
            source: region.source ?? "auto_text",
          },
    );
  }
  return sortAnswerRegions([...byPage.values()]);
}

function mapMaterial(material: WireMaterial): ReviewMaterial {
  return {
    id: material.id,
    sectionId: material.sectionId,
    ordinal: material.ordinal,
    content: material.content,
    pageNumber: material.pageNumber,
    regions: (material.regions ?? [])
      .map((region) => ({ pageNumber: region.pageNumber, bbox: { ...region.bbox } }))
      .sort((a, b) => a.pageNumber - b.pageNumber),
    origin: material.origin,
    questionIds: [...material.questionIds],
    assets: sortMaterialAssets(
      (material.assets ?? []).map((asset) => ({
        id: asset.id,
        pageNumber: asset.pageNumber,
        bbox: { ...asset.bbox },
        url: asset.imageUrl ?? null,
      })),
    ),
  };
}

function sortMaterialAssets(assets: readonly ReviewMaterialAsset[]): ReviewMaterialAsset[] {
  return [...assets].sort((a, b) => a.pageNumber - b.pageNumber || a.bbox.y - b.bbox.y);
}

/** 候选题排序：「下一题」（`after`）在前、「上一题」（`before`）在后（决策 32）；同类保持服务端顺序。 */
function sortCandidates(candidates: readonly ReviewLooseImageCandidate[]): ReviewLooseImageCandidate[] {
  const rank = (candidate: ReviewLooseImageCandidate) => (candidate.relation === "after" ? 0 : 1);
  return [...candidates].sort((a, b) => rank(a) - rank(b)).map((candidate) => ({ ...candidate }));
}

function mapLooseImage(image: WireLooseImage): ReviewLooseImage {
  return {
    id: image.id,
    pageNumber: image.pageNumber,
    bbox: { ...image.bbox },
    status: image.status,
    reason: image.reason,
    candidates: sortCandidates(image.candidates ?? []),
    boundQuestionId: image.boundQuestionId ?? null,
    boundMaterialId: image.boundMaterialId ?? null,
    boundAssetId: image.boundAssetId ?? null,
  };
}

/** 待绑定图片按页码 × 自上而下排（服务端本来就这样给，客户端再排一次，不依赖传输顺序）。 */
function sortLooseImageOrder(images: Record<string, ReviewLooseImage>, order: readonly string[]): string[] {
  return [...order].sort((a, b) => {
    const left = images[a];
    const right = images[b];
    if (!left || !right) return 0;
    return left.pageNumber - right.pageNumber || left.bbox.y - right.bbox.y;
  });
}

/** 载荷里的待绑定图片（10e 之前的服务端不给 `looseImages`＝没有）。 */
function mapLooseImages(payload: ReviewDocumentPayload): {
  looseImages: Record<string, ReviewLooseImage>;
  looseImageOrder: string[];
} {
  const looseImages: Record<string, ReviewLooseImage> = {};
  const order: string[] = [];
  for (const wire of payload.looseImages ?? []) {
    if (looseImages[wire.id]) continue;
    looseImages[wire.id] = mapLooseImage(wire);
    order.push(wire.id);
  }
  return { looseImages, looseImageOrder: sortLooseImageOrder(looseImages, order) };
}

/** 载荷里全部分节的材料：顺序＝分节顺序 × 节内 `ordinal`（10d 之前的服务端不给 `materials`＝没有）。 */
function mapMaterials(payload: ReviewDocumentPayload): {
  materials: Record<string, ReviewMaterial>;
  materialOrder: string[];
} {
  const materials: Record<string, ReviewMaterial> = {};
  const materialOrder: string[] = [];
  for (const section of payload.sections) {
    const ordered = [...(section.materials ?? [])].sort((a, b) => a.ordinal - b.ordinal);
    for (const wire of ordered) {
      if (materials[wire.id]) continue;
      materials[wire.id] = mapMaterial(wire);
      materialOrder.push(wire.id);
    }
  }
  return { materials, materialOrder };
}

/** 线上标签里来源为 `ai` 的名字（10d 之前的服务端不给 `source`＝都是教师挂的）。 */
function aiTagNamesOf(tags: readonly ReviewTag[]): string[] {
  return tags.filter((tag) => tag.source === "ai").map((tag) => tag.name);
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
    // 10d §五「可疑纠正」：视觉把文字层的内容改得面目全非 / 凭空多出数字或选项字母。旧服务端不给＝否。
    suspicious: diff.suspicious ?? false,
    resolution: null,
  };
}

/**
 * 合并相关的三个字段（`QuestionOut` 与 `QuestionReviewOut` 都有；旧服务端不给＝没有来源、不在组里、没标过）。
 * 浅拷贝一层，reducer 不持有载荷的对象。
 */
function mapMergeFields(
  question: Pick<WireQuestion, "sources" | "merge" | "mergeOptOut">,
): Pick<ReviewQuestion, "sources" | "merge" | "mergeOptOut"> {
  return {
    sources: (question.sources ?? []).map((source) => ({ ...source })),
    merge: question.merge ? { ...question.merge } : null,
    mergeOptOut: question.mergeOptOut ?? false,
  };
}

function mapMergeTarget(target: ReviewMergeTarget | null | undefined): ReviewMergeTarget | null {
  return target ? { ...target, source: { ...target.source } } : null;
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
    // 识题不输出题目整体范围（08 的约定，线上 bbox 为 null）：先给新增框选同款的默认框，教师拖动后才落库。
    bbox: primary?.bbox ?? (question.bbox ? { ...question.bbox } : defaultRegionBBox([], question.pageNumber)),
    regions,
    answerRegions: mapAnswerRegions(question.id, question.answerRegions ?? []),
    assets: (question.assets ?? []).map((asset) => mapAsset(asset, pageNumbers)),
    tags: (question.tags ?? []).map((tag) => tag.name),
    aiTagNames: aiTagNamesOf(question.tags ?? []),
    tagSuggestions: [...(question.tagSuggestions ?? [])]
      .map((suggestion) => ({ ...suggestion }))
      .sort((a, b) => b.confidence - a.confidence),
    materialId: question.materialId ?? null,
    materialOrder: question.materialOrder ?? null,
    status: question.status,
    needsHumanReview: question.needsHumanReview ?? false,
    confidence: question.confidence,
    consistency: question.agreement ?? null,
    fieldDiffs: (question.fieldDiff ?? []).map(mapFieldDiff),
    ...mapMergeFields(question),
    mergeTarget: mapMergeTarget(question.mergeTarget),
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
    subjectNeedsReview: section.subjectNeedsReview ?? false,
  };
}

/** `diagnostics` 是 10d 新增的可选字段——旧服务端不给就是空清单。浅拷贝一层，reducer 不持有载荷的对象。 */
function mapDiagnostics(payload: ReviewDocumentPayload): ReviewDiagnostic[] {
  return (payload.diagnostics ?? []).map((diagnostic) => ({ ...diagnostic }));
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
    diagnostics: [],
    materials: {},
    materialOrder: [],
    looseImages: {},
    looseImageOrder: [],
    reviewReady: false,
    integrityFailure: null,
    stats: EMPTY_STATS,
    tagCatalog: [],
    listFilter: "all",
    selectedQuestionId: null,
    selectedMaterialId: null,
    selectedLooseImageId: null,
    currentPage: 1,
    zoom: DEFAULT_ZOOM,
    boxMode: "region",
    selectedAssetId: null,
    drag: null,
    dirtyQuestionIds: new Set(),
    adjustedQuestionIds: new Set(),
    saveState: IDLE_SAVE,
    bulk: { action: null, notice: "", showUnapprovedSummary: false },
    adoptNotice: null,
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
 * 把「选项」的任意一种线上形状收成 `{key, content}[]`——`null` 表示这个值根本不是选项列表。
 *
 * 为什么要收：双路差异里选项的 `textValue`/`visionValue` 是 08b `crossvalidate` 的比较形态，
 * **`[key, content]` 二元组**（`[["A", ""], ["B", ""]]`），不是题目上的 `{key, content}` 对象。「采纳文字层 / 视觉」
 * 以前原样写进 `question.options`，保存时 `PATCH /questions` / `batch-update` 回 422（`options[i]` 不是对象），
 * 「完成审核并入库」先保存、保存失败就停，看上去就是点了没反应（2026-09-27 教师反馈）。
 *
 * 两种形状都认：对象取 `key`/`content`，二元组取第 0 / 1 项；`content` 缺失或为 `null` 记空串；
 * `key` 为空的项丢弃。
 */
export function normalizeOptions(value: unknown): ReviewQuestionOption[] | null {
  if (!Array.isArray(value)) return null;
  const options: ReviewQuestionOption[] = [];
  for (const item of value) {
    let key: unknown;
    let content: unknown;
    if (Array.isArray(item)) {
      [key, content] = item;
    } else if (item !== null && typeof item === "object") {
      ({ key, content } = item as { key?: unknown; content?: unknown });
    } else {
      continue;
    }
    const normalizedKey = key == null ? "" : String(key).trim();
    if (!normalizedKey) continue;
    options.push({ key: normalizedKey, content: content == null ? "" : String(content) });
  }
  return options;
}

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
      return { options: normalizeOptions(value) ?? question.options };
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
        diagnostics: mapDiagnostics(payload),
        ...mapMaterials(payload),
        ...mapLooseImages(payload),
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
          // 例外是审核台上没有本地编辑态的字段——材料归属（10d §三：建/改/拆材料都立即落库，保留本地值只会让
          // 一道正在编辑的题挂在已经不存在的材料下面）与合并状态（10f §六：「不是同一道题」等同样立即落库）。
          questions[wireQuestion.id] =
            local && dirty.has(wireQuestion.id)
              ? {
                  ...local,
                  sectionId: wireSection.id,
                  materialId: wireQuestion.materialId ?? null,
                  materialOrder: wireQuestion.materialOrder ?? null,
                  ...mapMergeFields(wireQuestion),
                  mergeTarget: mapMergeTarget(wireQuestion.mergeTarget),
                }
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
      const { materials, materialOrder } = mapMaterials(payload);
      const { looseImages, looseImageOrder } = mapLooseImages(payload);
      // 选中题图在服务端被删掉（例如别处解除了绑定）→ 回到题框模式；答案区模式下那一页的答案区没了同理。
      const boxMode: ReviewBoxMode =
        state.boxMode === "asset" && !selectedAssetId
          ? "region"
          : state.boxMode === "answer" &&
              !selected?.answerRegions.some((region) => region.pageNumber === state.currentPage)
            ? "region"
            : state.boxMode;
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
        diagnostics: mapDiagnostics(payload),
        materials,
        materialOrder,
        // 选中的材料被拆掉了（别处拆的、或刷新前就没了）→ 退回题目编辑器。
        selectedMaterialId:
          state.selectedMaterialId && materials[state.selectedMaterialId] ? state.selectedMaterialId : null,
        looseImages,
        looseImageOrder,
        // 重新识别可能把一张 pending 的图换掉（有决定的图服务端保留，10e §2.2）→ 面板跟着关。
        selectedLooseImageId:
          state.selectedLooseImageId && looseImages[state.selectedLooseImageId] ? state.selectedLooseImageId : null,
        reviewReady: payload.reviewReady,
        integrityFailure: payload.integrityFailure,
        stats: payload.stats,
        selectedQuestionId,
        selectedAssetId,
        boxMode,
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
        selectedMaterialId: null,
        selectedLooseImageId: null,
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
        selectedMaterialId: null,
        selectedLooseImageId: null,
        selectedAssetId: asset.id,
        boxMode: "asset",
        currentPage: asset.page ?? question.page,
        drag: null,
      });
    }

    case "SELECT_MATERIAL": {
      if (action.materialId === null) {
        return state.selectedMaterialId === null ? state : withState(state, { selectedMaterialId: null });
      }
      const material = state.materials[action.materialId];
      if (!material) return state;
      return withState(state, {
        selectedMaterialId: material.id,
        selectedLooseImageId: null,
        // 选材料时不动选中题（右栏换成材料面板；再点任一道题就回到题目编辑器）。当前页跟到材料首段框。
        currentPage: material.regions[0]?.pageNumber ?? material.pageNumber,
        selectedAssetId: null,
        boxMode: "region",
        drag: null,
      });
    }

    case "APPLY_SERVER_MATERIAL": {
      const material = mapMaterial(action.material);
      const previous = state.materials[material.id];
      const members = new Set(material.questionIds);
      const questions: Record<string, ReviewQuestion> = { ...state.questions };
      // 被移出的成员回到普通题；新成员（含顺序变了的）写上归属与顺序。原对象能不换就不换（投影按身份比）。
      for (const id of previous?.questionIds ?? []) {
        const question = questions[id];
        if (question && !members.has(id) && question.materialId === material.id) {
          questions[id] = { ...question, materialId: null, materialOrder: null };
        }
      }
      material.questionIds.forEach((id, order) => {
        const question = questions[id];
        if (question && (question.materialId !== material.id || question.materialOrder !== order)) {
          questions[id] = { ...question, materialId: material.id, materialOrder: order };
        }
      });
      const materialOrder = previous ? state.materialOrder : [...state.materialOrder, material.id];
      return withState(state, {
        materials: { ...state.materials, [material.id]: material },
        materialOrder: sortMaterialOrder(state, materialOrder, material),
        questions,
      });
    }

    case "REMOVE_MATERIAL": {
      const material = state.materials[action.materialId];
      if (!material) return state;
      const materials = { ...state.materials };
      delete materials[material.id];
      const questions: Record<string, ReviewQuestion> = { ...state.questions };
      for (const id of material.questionIds) {
        const question = questions[id];
        if (question?.materialId === material.id) {
          questions[id] = { ...question, materialId: null, materialOrder: null };
        }
      }
      return withState(state, {
        materials,
        materialOrder: state.materialOrder.filter((id) => id !== material.id),
        questions,
        selectedMaterialId: state.selectedMaterialId === material.id ? null : state.selectedMaterialId,
      });
    }

    case "SELECT_LOOSE_IMAGE": {
      if (action.looseImageId === null) {
        return state.selectedLooseImageId === null ? state : withState(state, { selectedLooseImageId: null });
      }
      const image = state.looseImages[action.looseImageId];
      if (!image) return state;
      return withState(state, {
        selectedLooseImageId: image.id,
        // 与选材料同理：右栏换成绑定面板，选中题不动；当前页跟到图所在页，题图 / 答案区的编辑态收起。
        selectedMaterialId: null,
        currentPage: image.pageNumber,
        selectedAssetId: null,
        boxMode: "region",
        drag: null,
      });
    }

    case "APPLY_SERVER_LOOSE_IMAGE": {
      const next = mapLooseImage(action.looseImage);
      const previous = state.looseImages[next.id];
      let questions = state.questions;
      let materials = state.materials;
      let selectedAssetId = state.selectedAssetId;
      let boxMode = state.boxMode;
      const previousAsset = previous?.status === "bound" ? previous.boundAssetId : null;
      const nextAsset = next.status === "bound" ? next.boundAssetId : null;
      // 旧绑定建出的那张图不在这次的结果里了（撤销 / 换了目标）→ 从归属的题 / 材料身上拿掉（服务端已删）。
      if (previous && previousAsset && previousAsset !== nextAsset) {
        const owner = previous.boundQuestionId ? questions[previous.boundQuestionId] : undefined;
        if (owner?.assets.some((asset) => asset.id === previousAsset)) {
          questions = {
            ...questions,
            [owner.id]: { ...owner, assets: owner.assets.filter((asset) => asset.id !== previousAsset) },
          };
        }
        const material = previous.boundMaterialId ? materials[previous.boundMaterialId] : undefined;
        if (material?.assets.some((asset) => asset.id === previousAsset)) {
          materials = {
            ...materials,
            [material.id]: { ...material, assets: material.assets.filter((asset) => asset.id !== previousAsset) },
          };
        }
        if (selectedAssetId === previousAsset) {
          selectedAssetId = null;
          if (boxMode === "asset") boxMode = "region";
        }
      }
      // 新绑定建出的图：先乐观挂上（没有 URL），重取回来的服务端版本会替换它。
      if (nextAsset) {
        const owner = next.boundQuestionId ? questions[next.boundQuestionId] : undefined;
        if (owner && !owner.assets.some((asset) => asset.id === nextAsset)) {
          const asset = looseImageAsset(next, nextAsset, pageIdFor(state, next.pageNumber), owner.assets.length);
          questions = { ...questions, [owner.id]: { ...owner, assets: [...owner.assets, asset] } };
        }
        const material = next.boundMaterialId ? materials[next.boundMaterialId] : undefined;
        if (material && !material.assets.some((asset) => asset.id === nextAsset)) {
          const asset: ReviewMaterialAsset = { id: nextAsset, pageNumber: next.pageNumber, bbox: { ...next.bbox }, url: null };
          materials = { ...materials, [material.id]: { ...material, assets: sortMaterialAssets([...material.assets, asset]) } };
        }
      }
      const looseImages = { ...state.looseImages, [next.id]: next };
      return withState(state, {
        looseImages,
        looseImageOrder: previous
          ? state.looseImageOrder
          : sortLooseImageOrder(looseImages, [...state.looseImageOrder, next.id]),
        questions,
        materials,
        selectedAssetId,
        boxMode,
      });
    }

    case "APPLY_SERVER_QUESTION_MERGE": {
      const receipt = action.question;
      const current = state.questions[receipt.id];
      if (!current) return state;
      const fields = mapMergeFields(receipt);
      // 回执不带 `mergeTarget`：标了不合并（不会再并进去）或已经在组里（看 `merge`）时它就不成立了。
      const mergeTarget = fields.mergeOptOut || fields.merge ? null : current.mergeTarget;
      // 不走 `editQuestion`：合并状态不是待保存的改动，不标脏、不把保存态打回 idle。
      return withState(state, {
        questions: replaceQuestion(state, current.id, { ...current, ...fields, mergeTarget }),
      });
    }

    case "SET_BOX_MODE":
      return withState(state, {
        boxMode: action.mode,
        selectedAssetId: action.mode === "asset" ? state.selectedAssetId : null,
      });

    case "SET_CURRENT_PAGE": {
      // 答案区模式下翻到一页没有这道题答案区的页：编辑对象回到题框（否则 Delete / 数字微调在这一页上没有对象）。
      const selected = state.selectedQuestionId ? state.questions[state.selectedQuestionId] : undefined;
      const keepAnswer =
        state.boxMode !== "answer" ||
        Boolean(selected?.answerRegions.some((region) => region.pageNumber === action.pageNumber));
      return withState(state, {
        currentPage: action.pageNumber,
        boxMode: keepAnswer ? state.boxMode : "region",
      });
    }

    case "SET_ZOOM":
      return withState(state, { zoom: clamp(action.zoom, ZOOM_MIN, ZOOM_MAX) });

    case "SET_LIST_FILTER":
      // 不动选中项：选中题被筛掉时编辑器照旧显示它，键盘切题从它在完整列表里的位置往下找
      // （`adjacentQuestionId`）。点同一个筛选是空操作。
      if (state.listFilter === action.filter) return state;
      return withState(state, { listFilter: action.filter });

    // ----- 拖拽生命周期 --------------------------------------------------

    case "START_DRAG": {
      // 按下哪个框，哪个框就是当前编辑对象：按在答案区上＝选中答案区（`Delete` / 数字微调随之作用在它上面），
      // 按在题框上＝回到题框。只是一次按下（没有移动）也算——点一下答案区就是选中它。资产的编辑框只在资产模式下
      // 才画，按下它不改模式。
      const targetKind = action.drag.targetKind;
      return withState(state, {
        drag: { ...action.drag, box: { ...action.drag.box } },
        boxMode: targetKind === "asset" ? state.boxMode : targetKind,
        selectedAssetId: targetKind === "asset" ? state.selectedAssetId : null,
      });
    }

    case "PATCH_BOX": {
      const box = { ...action.box };
      const drag = state.drag;
      const questionId = drag?.questionId ?? state.selectedQuestionId;
      if (!questionId) return state;
      const question = state.questions[questionId];
      if (!question) return state;
      const targetKind = drag?.targetKind ?? state.boxMode;
      if (targetKind === "answer") {
        return reviewReducer(state, {
          type: "PATCH_ANSWER_BOX",
          questionId,
          pageNumber: drag?.pageNumber ?? state.currentPage,
          box,
        });
      }
      if (targetKind === "asset") {
        const assetId = drag?.targetId ?? state.selectedAssetId;
        if (!assetId) return state;
        const target = question.assets.find((asset) => asset.id === assetId);
        // 几何没变（一次没有位移的按下、输入框里敲回原值）→ 真正的空操作：不标脏、不产生待落库的差异。
        if (!target || sameBBox(target.bbox, box)) return state;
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
      const target = question.regions.find((region) => region.pageNumber === pageNumber);
      // 几何没变 → 空操作（返回原 state）。这条是「从没拖过的自动框被当成 manual 落库」的根因修复之一：
      // `applyMove` 会把越出页边的自动框钳回页内，一次零位移的 pointermove 就足以把整题翻成 manual 并在下一次
      // 通过时 PUT 上去（10e 验收前的真实回归，见 `useDragBox` 的死区）。
      if (!target || sameBBox(target.bbox, box)) return state;
      const regions = sortRegions(
        asManualRegions(question.regions).map((region) =>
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

    // ----- 答案区（10e §四.4）--------------------------------------------

    case "SELECT_ANSWER_BOX": {
      const question = state.questions[action.questionId];
      if (!question?.answerRegions.some((region) => region.pageNumber === action.pageNumber)) return state;
      return withState(state, {
        selectedQuestionId: question.id,
        selectedMaterialId: null,
        selectedLooseImageId: null,
        selectedAssetId: null,
        boxMode: "answer",
        currentPage: action.pageNumber,
        drag: null,
      });
    }

    case "PATCH_ANSWER_BOX": {
      const question = state.questions[action.questionId];
      if (!question) return state;
      const target = question.answerRegions.find((region) => region.pageNumber === action.pageNumber);
      // 与题框同一条空操作规则：几何没变就什么都不改（不标脏、不翻 manual）。
      if (!target || sameBBox(target.bbox, action.box)) return state;
      const box = { ...action.box };
      // 整段翻成 manual：`PUT {part: "answer"}` 把写入的每一块都记成 manual，本地提前镜像（同 `asManualRegions`）。
      const answerRegions = asManualRegions(question.answerRegions).map((region) =>
        region.pageNumber === action.pageNumber ? { ...region, bbox: box } : region,
      );
      const drag = state.drag;
      return withState(state, {
        questions: replaceQuestion(state, question.id, { ...question, answerRegions }),
        dirtyQuestionIds: addId(state.dirtyQuestionIds, question.id),
        saveState: IDLE_SAVE,
        drag:
          drag && drag.targetKind === "answer" && drag.questionId === question.id ? { ...drag, box } : drag,
      });
    }

    case "ADD_ANSWER_REGION": {
      const question = state.questions[action.questionId];
      if (!question) return state;
      const pageNumber = action.pageNumber ?? question.regions.at(-1)?.pageNumber ?? question.page;
      if (question.answerRegions.some((region) => region.pageNumber === pageNumber)) {
        return reviewReducer(state, { type: "SELECT_ANSWER_BOX", questionId: question.id, pageNumber });
      }
      const region: ReviewAnswerRegion = {
        id: answerRegionId(question.id, pageNumber),
        pageNumber,
        bbox: defaultAnswerBBox(question, pageNumber),
        source: "manual",
      };
      return withState(state, {
        questions: replaceQuestion(state, question.id, {
          ...question,
          answerRegions: sortAnswerRegions([...asManualRegions(question.answerRegions), region]),
        }),
        dirtyQuestionIds: addId(state.dirtyQuestionIds, question.id),
        saveState: IDLE_SAVE,
        selectedQuestionId: question.id,
        selectedMaterialId: null,
        selectedLooseImageId: null,
        selectedAssetId: null,
        boxMode: "answer",
        currentPage: pageNumber,
      });
    }

    case "REMOVE_ANSWER_REGION": {
      const question = state.questions[action.questionId];
      if (!question) return state;
      // 该页本来就没有答案区 → 真正的空操作（同 `REMOVE_REGION`）。
      if (!question.answerRegions.some((region) => region.pageNumber === action.pageNumber)) return state;
      return withState(state, {
        questions: replaceQuestion(state, question.id, {
          ...question,
          answerRegions: asManualRegions(
            question.answerRegions.filter((region) => region.pageNumber !== action.pageNumber),
          ),
        }),
        dirtyQuestionIds: addId(state.dirtyQuestionIds, question.id),
        saveState: IDLE_SAVE,
        // 删掉的就是选中的那块 → 编辑对象回到题框。
        boxMode: state.boxMode === "answer" ? "region" : state.boxMode,
      });
    }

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
        source: "manual",
      };
      const regions = sortRegions([...asManualRegions(question.regions), region]);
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
        asManualRegions(question.regions.filter((region) => region.pageNumber !== action.pageNumber)),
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
      // 10e：选中的是答案区 → 删当前页那块答案区（题框不动）。
      if (state.boxMode === "answer") {
        return reviewReducer(state, {
          type: "REMOVE_ANSWER_REGION",
          questionId,
          pageNumber: state.currentPage,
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
        // 摘掉的若是 AI 标签，角标一并去掉；再挂回来就是教师挂的。没有变化时保持原数组身份。
        aiTagNames: current.aiTagNames.includes(action.tag)
          ? current.aiTagNames.filter((tag) => tag !== action.tag)
          : current.aiTagNames,
      }));
    }

    case "APPLY_SERVER_TAGS": {
      const question = state.questions[action.questionId];
      if (!question) return state;
      return withState(state, {
        questions: replaceQuestion(state, question.id, {
          ...question,
          tags: action.tags.map((tag) => tag.name),
          aiTagNames: aiTagNamesOf(action.tags),
        }),
      });
    }

    case "REMOVE_TAG_SUGGESTION": {
      const question = state.questions[action.questionId];
      if (!question?.tagSuggestions.some((item) => item.id === action.suggestionId)) return state;
      return withState(state, {
        questions: replaceQuestion(state, question.id, {
          ...question,
          tagSuggestions: question.tagSuggestions.filter((item) => item.id !== action.suggestionId),
        }),
      });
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
      let questionCount = 0;
      let fieldCount = 0;
      for (const id of state.questionOrder) {
        const question = state.questions[id];
        if (!question) continue;
        const pending = question.fieldDiffs.filter((diff) => diff.resolution === null);
        if (pending.length === 0) continue;
        // 与逐条点「用文字层 / 用视觉」(`RESOLVE_CONFLICT_FIELD`) 完全同一口径：每条待处理差异都按所选来源落定。
        // 能写回正文的字段（题干 / 答案 / 解析 / 题号 / 分值 / 选项）写回；`images` / `option_count` / `existence` /
        // `section_label` 这类结构性维度 `applyFieldResolution` 返回 null——只记下裁决、正文不动（其正文本来就是
        // 服务端按「位置用 A、语义用 B」仲裁好的，docs/rebuild/08b §6.3）。
        //
        // 以前这里把结构性维度留在「待处理」里：一道题只剩选项数之类的差异时「采纳全部」是纯空操作，
        // 按钮点下去毫无反应，题目还永远停在冲突态。教师点「采纳全部…」并确认，就是要把它们都处理掉。
        let next: ReviewQuestion = {
          ...question,
          fieldDiffs: question.fieldDiffs.map((diff) => (diff.resolution === null ? { ...diff, resolution: source } : diff)),
        };
        for (const entry of pending) {
          const value = source === "text" ? entry.textValue : entry.visionValue;
          next = { ...next, ...(applyFieldResolution(next, entry.field, value) ?? {}) };
        }
        next = { ...next, consistency: "both_agree" };
        questions[id] = next;
        dirty.add(id);
        questionCount += 1;
        fieldCount += pending.length;
      }
      const adoptNotice: AdoptNotice = {
        seq: (state.adoptNotice?.seq ?? 0) + 1,
        source,
        questions: questionCount,
        fields: fieldCount,
      };
      if (questionCount === 0) return withState(state, { adoptNotice });
      return withState(state, {
        questions,
        dirtyQuestionIds: dirty,
        saveState: IDLE_SAVE,
        adoptNotice,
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

    case "SET_SECTION_SUBJECT_REVIEW": {
      const section = state.sections[action.sectionId];
      if (!section || section.subjectNeedsReview === action.subjectNeedsReview) return state;
      return withState(state, {
        sections: {
          ...state.sections,
          [section.id]: { ...section, subjectNeedsReview: action.subjectNeedsReview },
        },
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

/** 默认答案区的高度（百分点）——一两行答案 + 一小段解析的量级，教师再拖到准确位置。 */
const DEFAULT_ANSWER_HEIGHT = 12;

/**
 * 「添加答案区」的默认框（10e §四.4）：该页有题框 → 紧贴在题框下沿之下、与题框同宽（答案区在原卷上就接在
 * 题面之后）；没有题框 → 页面中部一条常规宽度的框。越出页底时整体上移到页内。
 */
export function defaultAnswerBBox(
  question: Pick<ReviewQuestion, "regions">,
  pageNumber: number,
): BBox {
  const region = question.regions.find((item) => item.pageNumber === pageNumber);
  if (!region) return { x: 8, y: 50, width: 84, height: DEFAULT_ANSWER_HEIGHT };
  const below = region.bbox.y + region.bbox.height + 1;
  return {
    x: region.bbox.x,
    y: clamp(below, 0, 100 - DEFAULT_ANSWER_HEIGHT),
    width: region.bbox.width,
    height: DEFAULT_ANSWER_HEIGHT,
  };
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

// ---------------------------------------------------------------------------
// docs/rebuild/10d §二：列表顺序 / 筛选 / 键盘切题 / 页面框线的纯选择器
//
// 规则只写在这里一处：`QuestionList` 用 `questionListGroups` 渲染，`ReviewPage` 的键盘切题用
// `questionListOrder`/`adjacentQuestionId`/`nextUnapprovedQuestionId` 走同一个顺序，`PageStage`
// 用 `questionBoxStatus`/`questionBoxLabels` 画框——渲染顺序与键盘顺序因此不可能漂移。
// ---------------------------------------------------------------------------

/** 被某条诊断的 `questionId` 引用的题——「有诊断」筛选与列表上的诊断标记。 */
export function diagnosedQuestionIds(state: Pick<ReviewState, "diagnostics">): Set<string> {
  const ids = new Set<string>();
  for (const diagnostic of state.diagnostics) {
    if (diagnostic.questionId) ids.add(diagnostic.questionId);
  }
  return ids;
}

/** 一道题是否落在某个筛选里（口径见 `QuestionListFilter`）。 */
export function matchesListFilter(
  question: Pick<ReviewQuestion, "id" | "status" | "consistency">,
  filter: QuestionListFilter,
  diagnosed: ReadonlySet<string>,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "pending":
      return question.status !== "approved";
    case "conflict":
      return question.consistency === "conflict";
    case "diagnosed":
      return diagnosed.has(question.id);
  }
}

/** 节内的一则共用材料及其（筛选后的）成员题。 */
export interface QuestionListMaterialGroup {
  material: ReviewMaterial;
  /** 成员题，顺序即 `material_order`（**不**按一致性重排：材料里的小题按原卷顺序读才有意义）。 */
  members: ReviewQuestion[];
}

export interface QuestionListGroup {
  section: ReviewSection;
  /** 本节的共用材料（按 `ordinal`），排在本节最前面——材料正文在原卷上本来就在它的小题之前。 */
  materials: QuestionListMaterialGroup[];
  /** 不属于任何材料、展开显示的题（非 `both_agree`），已按一致性等级排好。 */
  expanded: ReviewQuestion[];
  /** 不属于任何材料、收进「已一致」折叠组的题（`both_agree`）。 */
  agreed: ReviewQuestion[];
  /** 本节**未筛选前**的题数——节标题上显示的是它。 */
  total: number;
}

/**
 * 左侧列表的分组 + 可见顺序（docs/rebuild/10 §2.4b + 10d §二.5 / §三）。
 *
 * 分节按 `sectionOrder`；节内先放共用材料（成员按 `material_order`），再放其余题目：
 * `sortQuestionsByConsistency`（conflict 最前）、`both_agree` 分进折叠组。筛选对成员题同样生效；
 * 成员被筛光的材料不显示。`all` 保留空节（教师可能正要往里移题），其余筛选只保留有命中的节。
 */
export function questionListGroups(
  state: ReviewState,
  filter: QuestionListFilter = state.listFilter,
): QuestionListGroup[] {
  const diagnosed = diagnosedQuestionIds(state);
  const matches = (question: ReviewQuestion) => matchesListFilter(question, filter, diagnosed);
  const groups: QuestionListGroup[] = [];
  for (const { section, questions } of questionsBySection(state)) {
    const members = new Set<string>();
    const materials: QuestionListMaterialGroup[] = [];
    for (const materialId of state.materialOrder) {
      const material = state.materials[materialId];
      if (!material || material.sectionId !== section.id) continue;
      const all = material.questionIds
        .map((id) => state.questions[id])
        .filter((question): question is ReviewQuestion => question?.sectionId === section.id);
      // 被筛掉的成员也算「在材料里」——它们不会掉回普通题列表。
      for (const question of all) members.add(question.id);
      const visible = all.filter(matches);
      if (filter !== "all" && visible.length === 0) continue;
      materials.push({ material, members: visible });
    }
    const loose = sortQuestionsByConsistency(questions.filter((question) => !members.has(question.id))).filter(
      matches,
    );
    if (filter !== "all" && loose.length === 0 && materials.length === 0) continue;
    groups.push({
      section,
      materials,
      expanded: loose.filter((question) => question.consistency !== "both_agree"),
      agreed: loose.filter((question) => question.consistency === "both_agree"),
      total: questions.length,
    });
  }
  return groups;
}

/** 列表的可见顺序（题目 id），与 `QuestionList` 自上而下的渲染顺序逐一对应（材料头本身不在其中）。 */
export function questionListOrder(
  state: ReviewState,
  filter: QuestionListFilter = state.listFilter,
): string[] {
  return questionListGroups(state, filter).flatMap((group) =>
    [...group.materials.flatMap((item) => item.members), ...group.expanded, ...group.agreed].map(
      (question) => question.id,
    ),
  );
}

/**
 * 选中的是材料头时 `↑`/`↓` 的目标：材料头在列表里紧挨在它的第一道（可见）成员之前，所以 ↓ 是那道
 * 成员、↑ 是它前面的那一道。成员都被筛掉了 → 退回 `adjacentQuestionId` 的「没有当前题」规则。
 */
export function questionNextToMaterial(
  state: ReviewState,
  materialId: string,
  delta: 1 | -1,
): string | null {
  const material = state.materials[materialId];
  if (!material) return null;
  const visible = questionListOrder(state);
  const memberSet = new Set(material.questionIds);
  const first = visible.findIndex((id) => memberSet.has(id));
  if (first < 0) return adjacentQuestionId(state, null, delta);
  return (delta > 0 ? visible[first] : visible[first - 1]) ?? null;
}

/** 材料正文的一行摘要（列表头 / 画廊用）：压掉换行与多余空白，超长截断加省略号。 */
export function materialExcerpt(content: string, max = 24): string {
  const flat = content.replace(/\s+/g, " ").trim();
  if (!flat) return "（正文为空）";
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * 键盘 `↑`/`↓`（`K`/`J`）的目标：当前题在**筛选后**列表里的上一道/下一道。到头返回 `null`（不回绕）。
 *
 * 当前题被筛掉了（例如在「冲突」筛选里刚把它裁决成一致）时，从它在**完整列表**里的位置往同一方向
 * 找第一道可见的题——教师按 ↓ 期待的是「往下走」，而不是被弹回列表顶部。没有当前题时 ↓ 取第一道、
 * ↑ 取最后一道。
 */
export function adjacentQuestionId(
  state: ReviewState,
  currentId: string | null,
  delta: 1 | -1,
): string | null {
  const visible = questionListOrder(state);
  if (visible.length === 0) return null;
  if (currentId) {
    const index = visible.indexOf(currentId);
    if (index >= 0) return visible[index + delta] ?? null;
    const full = questionListOrder(state, "all");
    const fullIndex = full.indexOf(currentId);
    if (fullIndex >= 0) {
      const visibleSet = new Set(visible);
      for (let cursor = fullIndex + delta; cursor >= 0 && cursor < full.length; cursor += delta) {
        const id = full[cursor];
        if (id !== undefined && visibleSet.has(id)) return id;
      }
      return null;
    }
  }
  return (delta > 0 ? visible[0] : visible.at(-1)) ?? null;
}

/**
 * `Enter` 通过当前题之后该选中的题：`order`（**通过之前**拍下的可见顺序——「待审」筛选下刚通过的题
 * 会从列表里消失，拿通过之后的顺序就找不到起点）里、当前题之后第一道**还没通过**的题，到尾部回绕
 * 到开头；全卷都通过了返回 `null`。当前题本身永远不算候选。
 */
export function nextUnapprovedQuestionId(
  state: Pick<ReviewState, "questions">,
  order: readonly string[],
  currentId: string | null,
): string | null {
  const count = order.length;
  if (count === 0) return null;
  const start = currentId ? order.indexOf(currentId) : -1;
  for (let step = 1; step <= count; step += 1) {
    const id = order[(start + step + count) % count];
    if (id === undefined || id === currentId) continue;
    const question = state.questions[id];
    if (question && question.status !== "approved") return id;
  }
  return null;
}

/**
 * 页面框线的状态色（10d §二.1）：已通过或两路一致 → 绿（`done`），冲突 → 橙，其余（仅视觉/仅文字/
 * 纯视觉/无一致性信息）→ 灰（`pending`）。已通过优先于冲突：教师已经放行的题不再喊「冲突」。
 */
export type QuestionBoxStatus = "done" | "conflict" | "pending";

export function questionBoxStatus(
  question: Pick<ReviewQuestion, "status" | "consistency">,
): QuestionBoxStatus {
  if (question.status === "approved" || question.consistency === "both_agree") return "done";
  if (question.consistency === "conflict") return "conflict";
  return "pending";
}

const CN_ORDINAL = "一二三四五六七八九十百零〇两";
/** Ⅰ ~ Ⅻ（U+2160 ~ U+216B）。 */
const ROMAN_ORDINAL = "Ⅰ-Ⅻ";

/**
 * 节标签里的「序号」写法，按优先级试：
 *
 * 1. `第一部分` / `第Ⅱ卷` / `第3节` → 一 / Ⅱ / 3
 * 2. `Part A` / `Section 2` → A / 2
 * 3. `（一）` / `(2)` → 一 / 2
 * 4. `一、选择题` / `Ⅱ. 阅读` / `3．解答` / `B、…` → 一 / Ⅱ / 3 / B
 */
const SECTION_TAG_PATTERNS: readonly RegExp[] = [
  new RegExp(`^第\\s*([${CN_ORDINAL}\\d${ROMAN_ORDINAL}]{1,3})\\s*(?:部分|卷|节|大题|篇|单元|模块)`),
  new RegExp(`^(?:part|section)\\s*([a-z\\d${ROMAN_ORDINAL}]{1,3})(?=$|[\\s.:：、,，)）-])`, "i"),
  new RegExp(`^[（(]\\s*([${CN_ORDINAL}\\d]{1,3})\\s*[)）]`),
  new RegExp(`^([${CN_ORDINAL}]{1,3}|[${ROMAN_ORDINAL}]{1,2}|\\d{1,2}|[A-Z])\\s*[、．.，,:：)）]`),
];

/**
 * 节的「简称」：从节标签里取出它的序号（`一、选择题` → `一`）。取不到返回 `null`（`听力`、`阅读理解`
 * 这类没有序号的标签），由 `questionBoxLabels` 退回序位编号。
 */
export function sectionShortTag(label: string): string | null {
  const text = label.trim();
  for (const pattern of SECTION_TAG_PATTERNS) {
    const tag = pattern.exec(text)?.[1];
    if (tag) return tag.toUpperCase();
  }
  return null;
}

const CJK_RE = /[㐀-鿿]/;

/**
 * 节的「简名」：去掉序号与括注后的名字（`一、选择题（每题 5 分）` → `选择`，`第二部分 阅读理解` → `阅读理解`），
 * 至多 4 个字；以「题」结尾且至少 3 个字时去掉「题」。取不出、或不含汉字（`Part B Listening` 截成 4 个字母
 * 反而难认）时返回 `null`。
 *
 * 框上优先用它而不是序号：9px 下「一」「二」像破折号和等号，「选择」「填空」一眼就认得出。
 */
export function sectionShortName(label: string): string | null {
  let text = label.trim();
  for (const pattern of SECTION_TAG_PATTERNS) {
    const match = pattern.exec(text);
    if (match) {
      text = text.slice(match[0].length);
      break;
    }
  }
  text = text.replace(/^[\s、．.，,:：)）-]+/, "");
  text = text.split(/[（(\s,，:：;；]/)[0] ?? "";
  if (text.length >= 3 && text.endsWith("题")) text = text.slice(0, -1);
  if (!text || !CJK_RE.test(text)) return null;
  return text.length > 4 ? text.slice(0, 4) : text;
}

/** 页面框上的题号标签：`sectionTag` 只在跨节同号时有值；`text` 是拼好的整串（aria / 测试用）。 */
export interface QuestionBoxLabel {
  sectionTag: string | null;
  number: string;
  /** `一·3`（跨节同号）或 `3`。 */
  text: string;
}

/**
 * 每道题在页面框上的**题号标签**（10d §二.1「左上角标题号，跨节同号时加节简称」）。
 *
 * - 题号在全卷只出现在一个节里 → 就是题号本身（`3`）。
 * - 同一题号出现在 ≥2 个节里（`一、选择题` 第 3 题与 `二、填空题` 第 3 题）→ 节简称 + 题号，读作
 *   `选择·3`、`填空·3`。框上把节简称画成标签里的一枚**独立小块**（`BoxOverlay` 的
 *   `.question-box-section`），与题号分开。节简称按四级取，**只在涉及同号的那几节之间**比较：
 *   0. 节学科（`英语`、`语文`、`数学`）——全都有且互不相同就用它。多学科卷子（每科一节、题号各自从 1 起）
 *      最常见，学科名比节名更好认；真卷上路径 A 推断的节名（「第2节（结构推断）」）取不出简名，
 *      没有这一级会一路退到序位编号，框上读作「11」（节 1 · 第 1 题），很容易被看成第 11 题；
 *   1. 简名（`sectionShortName`：`选择`、`填空`、`阅读理解`）——全都取得出且互不相同就用它；
 *   2. 否则序号（`sectionShortTag`：`一`、`二`、`Ⅱ`、`B`）——全都取得出且互不相同就用它；
 *   3. 否则这几节在 `sectionOrder` 里的 1 起序位：`1·3`、`2·3`——宁可朴素，也不能让两个框写着同一个字。
 *
 * 判定按去掉首尾空白的题号比较；只看题目实际所在的节（空节不参与）。
 */
export function questionBoxLabels(state: ReviewState): Record<string, QuestionBoxLabel> {
  const sectionsByNumber = new Map<string, Set<string>>();
  for (const id of state.questionOrder) {
    const question = state.questions[id];
    if (!question) continue;
    const key = question.number.trim();
    const sections = sectionsByNumber.get(key) ?? new Set<string>();
    sections.add(question.sectionId);
    sectionsByNumber.set(key, sections);
  }

  const involved = new Set<string>();
  for (const sections of sectionsByNumber.values()) {
    if (sections.size > 1) for (const sectionId of sections) involved.add(sectionId);
  }

  const tags = new Map<string, string>();
  if (involved.size > 0) {
    const sectionIds = [...involved];
    const labelOf = (sectionId: string) => state.sections[sectionId]?.label ?? "";
    // 一级一级试：全都取得出、且互不相同的那一级才用。
    const tiers: Array<(sectionId: string) => string | null> = [
      (sectionId) => state.sections[sectionId]?.subject?.trim() || null,
      (sectionId) => sectionShortName(labelOf(sectionId)),
      (sectionId) => sectionShortTag(labelOf(sectionId)),
      (sectionId) => {
        const position = state.sectionOrder.indexOf(sectionId);
        return position >= 0 ? String(position + 1) : null;
      },
    ];
    for (const tier of tiers) {
      const values = sectionIds.map(tier);
      if (values.every((value) => value !== null) && new Set(values).size === values.length) {
        sectionIds.forEach((sectionId, index) => tags.set(sectionId, values[index] as string));
        break;
      }
    }
  }

  const labels: Record<string, QuestionBoxLabel> = {};
  for (const id of state.questionOrder) {
    const question = state.questions[id];
    if (!question) continue;
    const number = question.number.trim();
    const duplicated = (sectionsByNumber.get(number)?.size ?? 0) > 1;
    const sectionTag = duplicated ? (tags.get(question.sectionId) ?? "?") : null;
    labels[id] = { sectionTag, number, text: sectionTag ? `${sectionTag}·${number}` : number };
  }
  return labels;
}

/**
 * 节内缺号的「最近一题」——漏题检查条点一条缺号时选中它（10d §二.4）。
 *
 * 优先取**题号小于缺号的最大者**（缺的那题多半就接在它后面，框也就在它下方），没有则取大于缺号的
 * 最小者；题号不是数字的节退回列表里的第一道。本节没有题返回 `null`（调用方改为跳到节的起始页）。
 */
export function nearestQuestionForGap(
  state: ReviewState,
  sectionId: string | null,
  missingNumber: number,
): string | null {
  if (!sectionId) return null;
  const questions = state.questionOrder
    .map((id) => state.questions[id])
    .filter((question): question is ReviewQuestion => question?.sectionId === sectionId);
  if (questions.length === 0) return null;
  let before: { id: string; value: number } | null = null;
  let after: { id: string; value: number } | null = null;
  for (const question of questions) {
    const text = question.number.trim();
    const value = Number(text);
    if (text === "" || !Number.isFinite(value)) continue;
    if (value < missingNumber && (!before || value > before.value)) before = { id: question.id, value };
    if (value > missingNumber && (!after || value < after.value)) after = { id: question.id, value };
  }
  return before?.id ?? after?.id ?? questions[0]?.id ?? null;
}

// ---------------------------------------------------------------------------
// docs/rebuild/10e §四.1：待绑定图片的纯选择器
// ---------------------------------------------------------------------------

/** 还没处理的待绑定图片（按页码 × 自上而下）——漏题检查条的「待绑定图片 N」与入库门槛都数它。 */
export function pendingLooseImages(state: Pick<ReviewState, "looseImages" | "looseImageOrder">): ReviewLooseImage[] {
  return state.looseImageOrder.flatMap((id) => {
    const image = state.looseImages[id];
    return image && image.status === "pending" ? [image] : [];
  });
}

/**
 * 「绑定建出的那张图」→ 待绑定图片：题目编辑器 / 材料面板据此给那张图挂「解除绑定」（匹配 `boundAssetId`）。
 * 只收 `bound` 的。
 */
export function looseImagesByAssetId(
  state: Pick<ReviewState, "looseImages" | "looseImageOrder">,
): Map<string, ReviewLooseImage> {
  const index = new Map<string, ReviewLooseImage>();
  for (const id of state.looseImageOrder) {
    const image = state.looseImages[id];
    if (image?.status === "bound" && image.boundAssetId) index.set(image.boundAssetId, image);
  }
  return index;
}

/**
 * 一张待绑定图片落在哪一节——「设为共用材料的图」只能选**本节**的材料、只能勾本节的题（材料成员必须同节）。
 * 取「下一题」所在节，没有则取「上一题」的（节首的图只有下一题；卷末的只有上一题）；没有候选时为 `null`。
 */
export function looseImageSectionId(
  state: Pick<ReviewState, "questions">,
  image: Pick<ReviewLooseImage, "candidates">,
): string | null {
  for (const relation of ["after", "before"] as const) {
    const candidate = image.candidates.find((item) => item.relation === relation);
    if (!candidate) continue;
    return state.questions[candidate.questionId]?.sectionId ?? candidate.sectionId;
  }
  return null;
}

// ---------------------------------------------------------------------------
// docs/rebuild/10e §八.2（决策 32 修订、37~39）：左栏「题图绑定」、勾选清单、图的当前框
// ---------------------------------------------------------------------------

type LooseImageBinding = Pick<ReviewLooseImage, "status" | "boundQuestionId" | "boundMaterialId">;

/**
 * 一张**已绑定**的图现在属于哪些题：绑到题 → 那一道；绑成共用材料的图 → 材料的成员（`material_order`）。本地找不到的
 * 题略过；不是 `bound`、或目标还没到本地（多题绑定刚建出的材料要等重取）时为空。
 */
export function looseImageTargetQuestionIds(
  state: Pick<ReviewState, "questions" | "materials">,
  image: LooseImageBinding,
): string[] {
  if (image.status !== "bound") return [];
  if (image.boundQuestionId) return state.questions[image.boundQuestionId] ? [image.boundQuestionId] : [];
  const material = image.boundMaterialId ? state.materials[image.boundMaterialId] : undefined;
  return material ? material.questionIds.filter((id) => Boolean(state.questions[id])) : [];
}

/**
 * 已绑定的图「连到哪里」的说明：「第 11 题」/「第 11、12 题」（材料的成员）/「共用材料」（成员还没到本地）；不是 `bound`
 * 为 `null`。左栏「题图绑定」与绑定面板共用这一处。
 */
export function looseImageTargetLabel(
  state: Pick<ReviewState, "questions" | "materials">,
  image: LooseImageBinding,
): string | null {
  if (image.status !== "bound") return null;
  const ids = looseImageTargetQuestionIds(state, image);
  if (ids.length > 0) {
    return `第 ${ids.map((id) => state.questions[id]?.number.trim() ?? "?").join("、")} 题`;
  }
  return image.boundMaterialId ? "共用材料" : null;
}

/** 左栏「题图绑定」的一行（10e §八.2.1）。 */
export interface LooseImageRailItem {
  image: ReviewLooseImage;
  /** `bound` 时连到哪里（`looseImageTargetLabel`），其余状态为 `null`。 */
  targetLabel: string | null;
  /** 绑成的是共用材料的图（行尾加一枚「共用材料」小标）。 */
  viaMaterial: boolean;
}

/** 左栏「题图绑定」：本卷**全部**待绑定图片（三种状态），按页码 × 自上而下。 */
export function looseImageRailItems(
  state: Pick<ReviewState, "looseImages" | "looseImageOrder" | "questions" | "materials">,
): LooseImageRailItem[] {
  return state.looseImageOrder.flatMap((id) => {
    const image = state.looseImages[id];
    if (!image) return [];
    return [
      {
        image,
        targetLabel: looseImageTargetLabel(state, image),
        viaMaterial: image.status === "bound" && !image.boundQuestionId && Boolean(image.boundMaterialId),
      },
    ];
  });
}

/**
 * 卷面顺序：分节按 `sectionOrder`，节内按题号（`compareQuestionNumbers`，同号按 `questionOrder`）。不是列表顺序——
 * 列表节内按一致性排（冲突在前），勾选清单与「其他题…」要按原卷读才顺。
 */
export function questionsInPaperOrder(state: Pick<ReviewState, "questions" | "questionOrder" | "sectionOrder">): ReviewQuestion[] {
  const rank = new Map(state.questionOrder.map((id, index) => [id, index]));
  const sectionRank = new Map(state.sectionOrder.map((id, index) => [id, index]));
  const questions = state.questionOrder.flatMap((id) => {
    const question = state.questions[id];
    return question ? [question] : [];
  });
  return questions.sort(
    (a, b) =>
      (sectionRank.get(a.sectionId) ?? Number.MAX_SAFE_INTEGER) - (sectionRank.get(b.sectionId) ?? Number.MAX_SAFE_INTEGER) ||
      compareQuestionNumbers(a.number.trim(), b.number.trim()) ||
      (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0),
  );
}

/** 勾选清单一直列到「下一题」之后第几道（决策 32 修订：短文图一般属于下面两题，多给两道余量）。 */
export const LOOSE_CHOICE_TAIL = 3;

/** 绑定面板勾选清单的一行。 */
export interface LooseImageChoice {
  question: ReviewQuestion;
  /** 是候选时的关系（「下一题」/「上一题」），不是候选为 `null`。 */
  relation: ReviewLooseImageCandidate["relation"] | null;
  /** 下一题题干带引用提示词——标「推荐」。 */
  suggested: boolean;
}

/** 图所在节的题（卷面顺序）与两个候选在其中的位置。 */
function looseImageNeighbourhood(state: ReviewState, image: Pick<ReviewLooseImage, "candidates">) {
  const sectionId = looseImageSectionId(state, image);
  const sectionQuestions = sectionId
    ? questionsInPaperOrder(state).filter((question) => question.sectionId === sectionId)
    : [];
  const indexOf = (relation: ReviewLooseImageCandidate["relation"]) => {
    const candidate = image.candidates.find((item) => item.relation === relation);
    return candidate ? sectionQuestions.findIndex((question) => question.id === candidate.questionId) : -1;
  };
  return { sectionQuestions, after: indexOf("after"), before: indexOf("before") };
}

/**
 * 绑定面板的勾选清单（10e §八.2.2）：本节从「上一题」起、到「下一题」之后第 `LOOSE_CHOICE_TAIL` 道为止（卷面顺序）；
 * 只有一个候选时从它起算。候选题不在本节（节首的图，「上一题」是上一节的最后一道）时仍放在清单最前——它是真实的候选，
 * 只是和本节的题不能一起按共用材料保存（面板会拦）。
 */
export function looseImageChoices(state: ReviewState, image: Pick<ReviewLooseImage, "candidates">): LooseImageChoice[] {
  const { sectionQuestions, after, before } = looseImageNeighbourhood(state, image);
  const anchors = [after, before].filter((index) => index >= 0);
  const range =
    anchors.length === 0
      ? []
      : sectionQuestions.slice(Math.min(...anchors), Math.max(after >= 0 ? after + LOOSE_CHOICE_TAIL : before, before) + 1);
  const inRange = new Set(range.map((question) => question.id));
  const outside = image.candidates.flatMap((candidate) => {
    const question = state.questions[candidate.questionId];
    return question && !inRange.has(question.id) ? [question] : [];
  });
  const candidateOf = (questionId: string) => image.candidates.find((item) => item.questionId === questionId);
  return [...outside, ...range].map((question) => {
    const candidate = candidateOf(question.id);
    return { question, relation: candidate?.relation ?? null, suggested: candidate?.suggested ?? false };
  });
}

/**
 * 打开绑定面板时预勾的题：已绑定 → 当前所属的题（`looseImageTargetQuestionIds`）；待绑定 → 「下一题 + 再下一题」
 * （同节卷面顺序，决策 32 修订：短文图一般属于下面两题）；没有「下一题」或已忽略 → 不预勾。
 */
export function looseImageDefaultSelection(state: ReviewState, image: ReviewLooseImage): string[] {
  if (image.status === "bound") return looseImageTargetQuestionIds(state, image);
  if (image.status !== "pending") return [];
  const { sectionQuestions, after } = looseImageNeighbourhood(state, image);
  if (after < 0) return [];
  return sectionQuestions.slice(after, after + 2).map((question) => question.id);
}

/**
 * 图在页面上的**当前**框：已绑定时取绑定建出的那张图（题图被拖过就是拖过之后的框；材料的图），找不到（还没重取回来）
 * 或未绑定时取待绑定图片自己的框。连线、定位高亮都跟着它走。
 */
export function looseImageCurrentBox(
  state: Pick<ReviewState, "questions" | "materials">,
  image: ReviewLooseImage,
): { pageNumber: number; bbox: BBox } {
  if (image.status === "bound" && image.boundAssetId) {
    const assetId = image.boundAssetId;
    const questionAsset = image.boundQuestionId
      ? state.questions[image.boundQuestionId]?.assets.find((asset) => asset.id === assetId)
      : undefined;
    if (questionAsset) return { pageNumber: questionAsset.page ?? image.pageNumber, bbox: questionAsset.bbox };
    const materialAsset = image.boundMaterialId
      ? state.materials[image.boundMaterialId]?.assets.find((asset) => asset.id === assetId)
      : undefined;
    if (materialAsset) return { pageNumber: materialAsset.pageNumber, bbox: materialAsset.bbox };
  }
  return { pageNumber: image.pageNumber, bbox: image.bbox };
}

// ---------------------------------------------------------------------------
// docs/rebuild/10f §六：同一道题合并显示的纯选择器
// ---------------------------------------------------------------------------

/**
 * 入库后会并进题库里已有那道题的题（有 `mergeTarget`），卷面顺序——漏题检查条的「入库后合并 N 题」数它，点它定位到
 * 第一道。**不是入库门槛**：它只是提示，入库照常进行。
 */
export function mergeTargetQuestions(
  state: Pick<ReviewState, "questions" | "questionOrder" | "sectionOrder">,
): ReviewQuestion[] {
  return questionsInPaperOrder(state).filter((question) => question.mergeTarget !== null);
}

/** 「另见」：同组里**别的**来源（去掉这道题自己），顺序照服务端给的（主版本在前、其余按上传时间正序）。 */
export function otherQuestionSources(question: Pick<ReviewQuestion, "id" | "sources">): ReviewQuestionSource[] {
  return question.sources.filter((source) => source.questionId !== question.id);
}
