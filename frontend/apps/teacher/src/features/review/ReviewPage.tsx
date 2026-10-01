/**
 * 审核台容器 —— docs/plan/10 §3.1/§3.3/§3.9、docs/rebuild/10 §2.4、验收 15~33。
 *
 * 这一层是 10 阶段集成度最高的地方，它一个人担三件事：
 *
 * 1. **路由与取数**：`/documents/:documentId/review` → `GET /documents/{id}/review`。首次注入走
 *    `useReducer` 的初始化器（`HYDRATE`）；**后续重取走 `MERGE_SERVER_QUESTIONS`**（见下）。
 * 2. **状态机的唯一持有者**：`reviewReducer` 的 `state` 在这里，T15~T17 的组件全部是
 *    props-in / callbacks-out，靠双 Context 拿到 state 与 dispatch。
 * 3. **落库编排**：保存 / 单题通过 / 批量标记入库 / 移出题库 / 删除框选与资产 / 手动补题 /
 *    重新识别 / 文档删除 / 答案导入，以及 SSE `done` → 重取。
 *
 * ## 双 Context 拆分（§3.3）
 *
 * ```
 *   ReviewStateProviders
 *     ├─ ReviewDataContext  projectReviewState(state)  ← QuestionList/Editor/DiffPanel/StatusBar
 *     └─ ReviewViewContext  state（每帧都换身份）       ← PageStage/BoxOverlay/CropPreview
 * ```
 *
 * 拖拽一帧只派发 `PATCH_BOX`；`projectReviewState` 把几何差异抹平，所以 data 侧那一帧连对象身份
 * 都不换，列表/编辑器/差异面板一个字节都不重渲染。**这条不变量的守卫是
 * `ReviewPage.test.tsx` 的渲染计数用例**——它同时钉住了「`dispatch` 必须恒稳定」：本组件在每次
 * 渲染时重建 JSX、并持有 reducer，`wrappedDispatch` 一旦换身份，context value 就跟着换，
 * 双 Context 拆分立刻失效。所以下面所有从组件里传给子组件的回调都用 `useCallback` 且依赖里
 * 只有**稳定**的东西；TanStack 的 mutation 对象不是稳定引用，统一从 `opsRef`（render 期赋值）
 * 里取，绝不进依赖数组。
 *
 * ## 为什么重取用 MERGE 而不是 HYDRATE
 *
 * `HYDRATE` 会把 `selectedQuestionId` 重置成第一题、`currentPage` 重置成第一页、`zoom` 回到
 * `DEFAULT_ZOOM`——SSE `done` 一到，教师正看着的第 37 题就被踢回第 1 题，滚动位置也白搭。
 * `MERGE_SERVER_QUESTIONS` 保留选中项 / 当前页 / 缩放 / 选中资产，并且**脏题保留本地版本**
 * （`reviewMachine.ts` 的硬规则），所以在编辑框里打到一半的字段不会被并发刷新吞掉。滚动位置是
 * DOM 的事（`.page-stage-continuous` 的 `scrollTop`），MERGE 不重挂任何节点，天然保留。
 *
 * ## 删除键的边界（唯一一个 keydown 监听）
 *
 * `Delete`/`Backspace` 只在**不在输入框里**时生效：`input`/`textarea`/`select`/`[contenteditable]`
 * 内一律放行给浏览器（否则在题干里按退格会删掉框选）。它删的是**框选**（region）或**选中资产**
 * （asset），由 `DELETE_SELECTED` 按 `boxMode` 决定，落库分别是 `PUT /questions/{id}/regions` 与
 * `DELETE /questions/{id}/assets/{asset_id}`。另外两种情形也放行：**模态对话框开着**（答案导入 /
 * 试卷详情，否则会隔着模态删掉当前页内容）与**带修饰键 / 已被 preventDefault** 的删除。
 *
 * **整题删除不在本阶段范围内**：契约里只有 11 阶段的占位端点（`POST /questions/{id}/delete` 之类
 * 尚未合并），所以这里**不派发任何"本地删掉一道题"的动作**——本地删了刷新就复活，比做不到更糟。
 *
 * ## 键盘切题 / 通过（docs/rebuild/10d §二.3，扩在**同一个** keydown 监听里）
 *
 * - `↑`/`↓`（或 `K`/`J`）：在左侧列表**当前筛选后的顺序**里切到上一道/下一道（`adjacentQuestionId`），
 *   并在舞台上定位高亮（`revealQuestion`）。到头不回绕。
 * - `Enter`：通过当前题——走与「保存并通过此题」按钮**同一个** `approveSelectedQuestion`（一条 PATCH，
 *   连带未保存字段）——落库成功后选中下一道未通过的题（`nextUnapprovedQuestionId`，通过**之前**拍下
 *   的可见顺序，回绕）。落库期间教师已经切走了就不再替他跳；已通过的题按 Enter 直接去下一道。
 * - 与删除键共用同一组放行规则：输入框 / 多行文本 / 下拉 / 可编辑区内、模态对话框开着、带修饰键、
 *   已被 `preventDefault`、IME 组字中，一律不响应。`Enter` 另外**不抢**聚焦在按钮 / 链接 / summary
 *   上的回车（那是浏览器的「点击」——焦点落在「完成审核并入库」上按回车，不该顺手再通过一道题）；
 *   唯一的例外是题目列表项与页面题框本身：它们被点过后焦点就停在那里，回车在那里就是「通过这道题」，
 *   并 `preventDefault` 掉按钮自身的点击激活。按住 Enter 的自动连发不算。
 *
 * ## 定位（docs/rebuild/10d §二.2）
 *
 * 左侧点题、键盘切题、漏题检查条、就绪提示条的「跳转修正」都走 `revealQuestion`：派发
 * `SELECT_QUESTION`，再调 `PageStage` 的命令式句柄把首段框滚到视口 20% 处并高亮。反方向（在页面上点框）
 * 由 `PageStage` 只选中、`QuestionList` 跟着选中项把列表项滚到可见。
 *
 * ## 10e：待绑定图片与答案区（docs/rebuild/10e §四）
 *
 * - **待绑定图片**的绑定 / 改绑 / 忽略 / 撤销（多题绑定成共用材料的图由服务端一步完成，见下面 §八.2）
 *   都是立即落库的请求（`runLooseRequest`），回执经 `APPLY_SERVER_LOOSE_IMAGE` 落本地；绑定建出 / 删掉的那张题图
 *   **同步进基线**（`applyLooseImageReceipt`）——它是服务端自己建删的，不是待保存的改动。409
 *   `loose_image_status_conflict` 只按 code 处理：说出来并重取。
 * - **答案区**与题框走同一个 `PUT /questions/{id}/regions`，但各是一个 part：差异清单按 part 分别算
 *   （`sameBoxesByPage`），只有动过的那个 part 才 PUT（答案区带 `part: "answer"`）。「没动过的框绝不 PUT」由三处
 *   共同保证：`useDragBox` 的点击死区、reducer 里几何没变的 `PATCH_BOX`/`PATCH_ANSWER_BOX` 是空操作、按页对齐的
 *   几何比较——否则一次「通过」就会把自动框冻成 manual（10e 验收前真卷上的回归，见 `ReviewPage.test.tsx`）。
 * - 「显示连线」是本机偏好（`reviewViewPrefs.ts`），不进 reducer。
 *
 * ## 10e §八.2：一图多题、改绑、左栏入口、右栏排版（决策 32 修订、37~39）
 *
 * - 绑定面板是勾选清单：`bindLooseImageNow` 按所选题数发 `{questionId}`（1 题）或 `{questionIds}`（≥ 2 题，服务端
 *   落成共用材料的图，必要时新建 / 清理材料），`{materialId}` 绑到本节已有材料；已绑定的图「修改绑定」走
 *   `rebindLooseImageNow`（`POST …/rebind`，服务端原子地删旧图、清空材料、按新目标绑）。回执照旧经
 *   `applyLooseImageReceipt` 落本地并同步基线；服务端建出 / 删掉的**材料**不在回执里，靠 `bind`/`rebind` mutation 自带的
 *   `qk.documentReview` 失效 → 重取 → MERGE 收敛（材料归属不进保存基线，MERGE 对脏题也跟服务端）。
 * - 左栏「题图绑定」（`QuestionList` 里的 `LooseImageRail`）点一条走 `revealLooseImage`；页面上点从待绑定图片绑过来的图
 *   同样打开绑定面板（`PageStage` 里判断）。
 * - 右栏：选中题时双路差异在最上方（`DataDiffPanel` 排第一），其后才是操作条、编辑器、本题图片。
 *
 * ## 10f §五、§六：同一道题合并显示与题目来源
 *
 * - **深链 `?question={id}`**：`ReviewSession` 只在审核组合取回来之后才挂载，所以挂载后的 effect 就是「数据加载完」——
 *   这份文档里有这道题就走 `revealQuestion`（选中 + 舞台定位，与左侧点题同一个出口，即时滚动），没有就忽略。同一份
 *   文档里参数变了（站内链接换了一道题）也跟着定位；换文档由 `ReviewLoader` 的 `key` 重挂。
 * - **右栏合并提示**（`DataMergeNotice` → `MergeNotice`，排在双路差异之后）：「不是同一道题」/「拆开」走
 *   `optOutQuestionMerge`，「设为主版本」走 `setQuestionMergeMain`，都是立即落库的请求（`runMergeRequest`，同
 *   `runMaterialRequest` 的外壳：忙碌标记 + 顶栏保存状态 + 错误落顶栏）。前两个不能撤销，先弹确认。回执经
 *   `APPLY_SERVER_QUESTION_MERGE` 落本地（不标脏、不动选中项），mutation 自带的失效让重取经 MERGE 收敛。409 `conflict`
 *   （题已经不在组里）只按 code 处理：说出来并重取。
 * - 来源链接是站内跳转；有未保存的改动时先问一句（`confirmLeaveForSource`），整页跳转会丢掉内存里的登录态。
 * - 漏题检查条的「入库后合并 N 题」只是提示，**不进任何入库门槛**。
 *
 * ## 两处契约事实，都影响了这里的实现
 *
 * 1. `POST /questions/{id}/re-extract` **没有请求体**，识别什么完全由服务端已经保存的
 *    `question_regions`（或题的 `page_number`+`bbox`）决定。所以「按新题框重新识别」必须**先
 *    `PUT /questions/{id}/regions` 把框选存上去**，再调 re-extract——顺序反了识别的还是旧框。
 * 2. `PATCH /documents/{id}` **不存在**（生成契约里是 `patch?: never`），所以「试卷详情」只能
 *    只读呈现 + 明确说明本阶段不可编辑，不伪造一个不会生效的保存按钮。
 */

import { memo, useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { Dispatch, ReactNode, RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { ArrowLeft, Check, FilePlus2, Layers, MoreHorizontal, RefreshCw, Save } from "lucide-react";
import { Dialog, StatusMark, useConfirm, usePrompt, useToast, type StatusKind } from "@jianti/ui";
import { LeaveQuestionDialog } from "./LeaveQuestionDialog";

import {
  LOOSE_IMAGE_STATUS_CONFLICT,
  qk,
  useBindLooseImage,
  useBindUnknownAnswer,
  useCreateDocumentMaterial,
  useDeleteDocumentMaterial,
  useDocumentEvents,
  useIgnoreLooseImage,
  useOptOutQuestionMerge,
  usePatchDocumentMaterial,
  useRebindLooseImage,
  useSetQuestionMergeMain,
  useUnbindLooseImage,
  type components,
  type DocumentEventName,
  type EventSourceFactory,
} from "@jianti/api-client";

import { AnswerImportDialog } from "../upload/components/AnswerImportDialog";
import { useAnswerImportOrchestration } from "../upload/hooks/useAnswerImportOrchestration";
import { flattenReviewQuestions } from "../upload/lib/answerImportQuestions";

import { AssetGallery } from "./AssetGallery";
import { CropPreview } from "./CropPreview";
import { DiffPanel } from "./DiffPanel";
import { Disclosure } from "./Disclosure";
import { formatDocumentEvent } from "./documentEventNotice";
import { LooseImagePanel, type LooseImageBindTarget } from "./LooseImagePanel";
import { MaterialCreatePanel, type MaterialCandidate } from "./MaterialCreatePanel";
import { MaterialEditor } from "./MaterialEditor";
import { MergeNotice } from "./MergeNotice";
import { MissingCheckBar } from "./MissingCheckBar";
import { PageStage, type PageStageHandle } from "./PageStage";
import { QuestionEditor } from "./QuestionEditor";
import { QuestionList } from "./QuestionList";
import { ReviewReadinessBanner } from "./ReviewReadinessBanner";
import { ReviewStatusActions, ReviewStatusMeta } from "./ReviewStatusBar";
import { ReviewStateProviders, useReviewData, useReviewView } from "./reviewContexts";
import {
  adjacentQuestionId,
  compareQuestionNumbers,
  defaultRegionBBox,
  initReviewState,
  looseImageChoices,
  looseImageDefaultSelection,
  looseImageSectionId,
  looseImageTargetLabel,
  looseImagesByAssetId,
  nextUnapprovedQuestionId,
  normalizeOptions,
  questionListOrder,
  questionNextToMaterial,
  questionsInPaperOrder,
  reviewReducer,
  sameBBox,
  sameBoxesByPage,
  type ReviewAction,
  type ReviewAnswerRegion,
  type ReviewDocument,
  type ReviewDocumentPayload,
  type ReviewQuestion,
  type ReviewRegion,
  type ReviewSection,
  type ReviewState,
  type ReviewApiError,
  type WireLooseImage,
} from "./reviewMachine";
import { REVIEW_QUESTION_PARAM } from "./reviewPaths";
import { readShowConnectors, writeShowConnectors } from "./reviewViewPrefs";
import {
  isMissingDocumentError,
  toReviewApiError,
  useApproveDocument,
  useBatchUpdateQuestions,
  useCreateManualQuestion,
  useDeleteDocument,
  useDeleteQuestionAsset,
  useDocumentReview,
  usePatchDocumentSection,
  useReExtractQuestion,
  useSaveQuestion,
  useUpdateQuestionAsset,
  useUpdateQuestionRegions,
} from "./reviewQueries";

// ---------------------------------------------------------------------------
// 类型别名（生成契约的局部缩写；类型不手写，全部来自 OpenAPI）
// ---------------------------------------------------------------------------

type QuestionPatchRequest = components["schemas"]["QuestionPatchRequest"];
type QuestionAssetPatchRequest = components["schemas"]["QuestionAssetPatchRequest"];
type QuestionRegionIn = components["schemas"]["QuestionRegionIn"];
type BatchQuestionUpdateItem = components["schemas"]["BatchQuestionUpdateItem"];
type DocumentSectionPatchRequest = components["schemas"]["DocumentSectionPatchRequest"];
type DeleteDocumentMode = components["schemas"]["DeleteDocumentRequest"]["mode"];
type LooseImageBindRequest = components["schemas"]["LooseImageBindRequest"];

/**
 * 绑定面板的目标 → `bind` / `rebind` 的请求体（三选一，10e §8.1）：1 题 `{questionId}`；≥ 2 题 `{questionIds}`（服务端
 * 按共用材料保存，决策 37）；本节已有材料 `{materialId}`。
 */
function looseBindBody(target: LooseImageBindTarget): LooseImageBindRequest {
  if (target.kind === "material") return { materialId: target.materialId };
  const [only, ...rest] = target.questionIds;
  return only !== undefined && rest.length === 0 ? { questionId: only } : { questionIds: target.questionIds };
}

// ---------------------------------------------------------------------------
// 展示文案
// ---------------------------------------------------------------------------

const KIND_LABELS: Record<string, string> = {
  with_answers: "含答案",
  questions_only: "无答案",
  answers_only: "仅答案",
};

const STATUS_LABELS: Record<string, string> = {
  uploading: "上传中",
  extracting: "识别中",
  reviewing: "待审核",
  complete: "已完成",
  failed: "识别失败",
};

// ---------------------------------------------------------------------------
// 差异比较（决定「哪些字段真的脏了」——PATCH 只带脏字段）
//
// 框的几何比较只有一处：`reviewMachine.ts` 的 `sameBoxesByPage`（按页码对齐、只看 pageNumber + bbox，不比 id /
// 顺序 / source）。题框（`part = question`）与答案区（`part = answer`，10e）各比各的：没动过的 part 绝不 PUT——
// 否则一次「通过」就会把自动框冻成 manual，重新识别再也覆盖不了它（10e 验收前的真实回归）。
// ---------------------------------------------------------------------------

/**
 * 只带**脏字段**的题目 PATCH 体。
 *
 * - 空对象＝这一题没有可落库的字段变化（标签走 `PUT /questions/{id}/tags`，框选走
 *   `PUT /questions/{id}/regions`，都不是这条路径）。
 * - `options` 按**身份**比：reducer 只在选项真的变了才铸新数组，所以身份比较既快又准；发出去的
 *   值是 `question.options ?? []`，**绝不显式发 `null`**——`options` 在库里是 NOT NULL，
 *   发 `null` 会换回一个 422（契约注解写明了）。
 * - `status` 现在**会**发：单题「保存并通过此题」改的就是它（`PATCH_QUESTION_FIELD{field:"status"}`
 *   把它标脏），服务端收到 `approved` 时会同步清 `needs_human_review`。批量入库仍走批量端点，
 *   不是这条路。
 * - `tagIds` 刻意不发：标签走 `PUT /questions/{id}/tags`，让两个写入方各管一处，避免同一列两条
 *   路径互相覆盖。
 */
function buildQuestionPatch(
  question: ReviewQuestion,
  base: ReviewQuestion,
): QuestionPatchRequest {
  const body: QuestionPatchRequest = {};
  if (question.number !== base.number) body.number = question.number;
  if (question.type !== base.type) body.type = question.type;
  if (question.stem !== base.stem) body.stem = question.stem;
  if (question.answer !== base.answer) body.answer = question.answer;
  if (question.analysis !== base.analysis) body.analysis = question.analysis;
  if (question.score !== base.score) body.score = question.score;
  if (question.sectionId !== base.sectionId) body.sectionId = question.sectionId;
  // 发出去之前再收一次形状（见 `normalizeOptions`）：任何一条路径把差异里的 `[key, content]` 二元组塞进了
  // `question.options`，都不该让整批保存 422、连带「完成审核并入库」卡住。
  if (question.options !== base.options) body.options = normalizeOptions(question.options) ?? [];
  if (question.status !== base.status) body.status = question.status;
  return body;
}

/**
 * 一次保存失败时，落不下去的是哪几道题（题号，按发送顺序去重）。
 *
 * `validation_failed` 的 `extra.errors[*].loc` 形如 `["body", "updates", i, ...]`（批量）或 `["body", ...]`（单题）：
 * 批量取第 3 段的下标映射回发出去的那一题；单题就是唯一那一题。认不出下标时返回空数组，调用方退回服务端的 `detail`。
 */
function failedQuestionNumbers(
  error: ReviewApiError,
  sent: readonly { questionId: string }[],
  questions: Readonly<Record<string, { number: string }>>,
): string[] {
  if (error.code !== "validation_failed") return [];
  const errors = Array.isArray(error.extra.errors) ? (error.extra.errors as { loc?: unknown }[]) : [];
  const indexes = new Set<number>();
  for (const item of errors) {
    const loc = Array.isArray(item.loc) ? item.loc : [];
    if (loc[1] === "updates" && typeof loc[2] === "number") indexes.add(loc[2]);
    else if (sent.length === 1) indexes.add(0);
  }
  const numbers: string[] = [];
  for (const index of [...indexes].sort((a, b) => a - b)) {
    const id = sent[index]?.questionId;
    const number = id ? questions[id]?.number : undefined;
    if (number && !numbers.includes(number)) numbers.push(number);
  }
  return numbers;
}

interface AssetOps {
  deletes: string[];
  updates: { assetId: string; body: QuestionAssetPatchRequest }[];
}

/**
 * 这一题相对基线还有**可落库**的改动吗？
 *
 * 「可落库」＝字段 PATCH ∪ 框选 `PUT regions` ∪ 资产增删改——正是 `persistQuestions` 的差异清单。
 * **标签刻意不在此内**：标签走 `PUT /questions/{id}/tags`，`buildQuestionPatch` 从来不带它。
 *
 * 用途是「一道题该不该继续算脏」：`ADD_TAG`/`REMOVE_TAG` 会把它标脏（reducer 语义如此），但标签
 * 不在差异清单里，于是标签写完后 `persistQuestions` 找不到任何待发请求、**也不会清脏**——脏标记
 * 就永远挂着（「保存（1）」不消失、每次入库白跑一次空保存、并发 MERGE 永远保留本地版本）。
 * 标签落库成功后用这个函数判定：没有别的待落库改动，才收起脏标记。
 */
function hasUnpersistedChanges(question: ReviewQuestion, base: ReviewQuestion): boolean {
  if (Object.keys(buildQuestionPatch(question, base)).length > 0) return true;
  if (!sameBoxesByPage(question.regions, base.regions)) return true;
  if (!sameBoxesByPage(question.answerRegions, base.answerRegions)) return true;
  const assets = buildAssetOps(question, base);
  return assets.deletes.length > 0 || assets.updates.length > 0;
}

/**
 * 资产侧的变化：删了哪些、改了哪些。
 *
 * 只处理**服务端已经有 id 的**资产——本阶段没有任何动作能凭空造出一张资产（`ReviewAction` 里
 * 只有改角色/绑字母/打散/删除），所以不存在"本地新建的资产需要创建端点"这条路。
 */
function buildAssetOps(question: ReviewQuestion, base: ReviewQuestion): AssetOps {
  const baseById = new Map(base.assets.map((asset) => [asset.id, asset]));
  const currentIds = new Set(question.assets.map((asset) => asset.id));
  const deletes: string[] = [];
  for (const asset of base.assets) {
    if (!currentIds.has(asset.id)) deletes.push(asset.id);
  }

  const updates: { assetId: string; body: QuestionAssetPatchRequest }[] = [];
  for (const asset of question.assets) {
    const before = baseById.get(asset.id);
    if (!before) continue;
    const body: QuestionAssetPatchRequest = {};
    if (asset.role !== before.role) body.role = asset.role;
    if (asset.optionKey !== before.optionKey) body.optionKey = asset.optionKey;
    if (asset.label !== before.label) body.label = asset.label;
    if (asset.position !== before.position) body.position = asset.position;
    if (!sameBBox(asset.bbox, before.bbox)) body.bbox = asset.bbox;
    if (Object.keys(body).length > 0) updates.push({ assetId: asset.id, body });
  }
  return { deletes, updates };
}

/**
 * 一题的落库清单。**先算清单、再发请求**：这样批量和单题走的是同一套差异逻辑，不会出现
 * 「顶部保存漏了框选、题内保存漏了资产」这类两边各写一份的漂移。
 */
interface PendingPersist {
  questionId: string;
  /** 发出去时这一题的对象——保存成功后只有它还是当前版本才推进基线（见 `persistQuestions`）。 */
  sent: ReviewQuestion;
  body: QuestionPatchRequest;
  /** 非 null 表示框选变了，要 `PUT /questions/{id}/regions`（整体替换）。 */
  regions: ReviewRegion[] | null;
  /** 非 null 表示答案区变了，要 `PUT /questions/{id}/regions {part: "answer"}`（空数组＝删掉答案区）。 */
  answerRegions: ReviewAnswerRegion[] | null;
  assetDeletes: string[];
  assetUpdates: { assetId: string; body: QuestionAssetPatchRequest }[];
}

function toRegionInput(region: ReviewRegion): QuestionRegionIn {
  // 不回传 `region.id`：服务端的语义是「数组顺序＝position」，整体替换后自己发号。
  return { bbox: region.bbox, pageNumber: region.pageNumber, pageId: region.pageId };
}

/** 答案区没有 pageId（线上 `AnswerRegionOut` 只给页码），服务端按页码解析。 */
function toAnswerRegionInput(region: ReviewAnswerRegion): QuestionRegionIn {
  return { bbox: region.bbox, pageNumber: region.pageNumber };
}

/** 分节三个可写字段的投影——分节基线与待发 PATCH 体都用它，字段只有这三处。 */
function sectionFields(section: ReviewSection): DocumentSectionPatchRequest {
  return { label: section.label, subject: section.subject, isQuestionSection: section.isQuestionSection };
}

/**
 * 分节当前的待发 PATCH 体：与**服务端基线**一致就返回 `null`（撤销回原值＝不再需要保存）。
 *
 * 「学科待确认」的节（10d §四）**不带 `subject`**：服务端只要看到请求体里有 `subject` 就把这个标记
 * 清掉（教师改过学科＝教师的决定），而改名 / 切换「题目节」并不等于确认了学科。确认学科走
 * `confirmSectionSubject` 的立即 PATCH（改学科下拉、点「学科待确认」都会触发），那一条才带 `subject`。
 */
function sectionPatchFrom(
  section: ReviewSection,
  base: DocumentSectionPatchRequest | undefined,
): DocumentSectionPatchRequest | null {
  const current = sectionFields(section);
  if (
    base &&
    current.label === base.label &&
    current.subject === base.subject &&
    current.isQuestionSection === base.isQuestionSection
  ) {
    return null;
  }
  if (section.subjectNeedsReview) {
    return { label: current.label, isQuestionSection: current.isQuestionSection };
  }
  return current;
}

function fallbackSection(sectionId: string): ReviewSection {
  return {
    id: sectionId,
    label: "未分节",
    subject: null,
    ordinal: 0,
    isQuestionSection: true,
    pageFrom: null,
    pageTo: null,
    missingNumbers: [],
    subjectNeedsReview: false,
  };
}

// ---------------------------------------------------------------------------
// 键盘：唯一一个 keydown 监听认的四种意图
// ---------------------------------------------------------------------------

type KeyIntent = "delete" | "previous" | "next" | "approve";

/** 按键 → 意图。`K`/`J` 大小写都认（开着大写锁定也能用）；Shift 组合在监听器里统一放行。 */
function keyIntent(key: string): KeyIntent | null {
  switch (key) {
    case "Delete":
    case "Backspace":
      return "delete";
    case "ArrowUp":
    case "k":
    case "K":
      return "previous";
    case "ArrowDown":
    case "j":
    case "J":
      return "next";
    case "Enter":
      return "approve";
    default:
      return null;
  }
}

/** 焦点在这些控件上时，回车是浏览器的「激活」（点击按钮 / 打开链接 / 开合 details），不是「通过此题」。 */
const ENTER_OWNED_BY_CONTROL = "button, a[href], summary, [role='button'], [role='radio'], [role='menuitem']";
/** 例外：题目列表项与页面题框——点过之后焦点停在那里，回车在那里就是「通过这道题」。 */
const ENTER_APPROVES_ON = ".question-list-item, .question-box";

/** 保存状态的展示文案（顶栏那一小块）。 */
function saveStateText(state: ReviewState, pendingSectionCount: number): string {
  if (state.saveState.status === "saving") return state.saveState.message || "保存中…";
  if (state.saveState.status === "error") return state.saveState.message || "保存失败";
  if (state.saveState.status === "saved") return state.saveState.message || "已保存";
  const dirty = state.dirtyQuestionIds.size;
  if (dirty > 0) return `有 ${dirty} 道题未保存`;
  if (pendingSectionCount > 0) return `有 ${pendingSectionCount} 个分节未保存`;
  return "";
}

// ---------------------------------------------------------------------------
// 页面壳：路由 → 取数 → 三种非正常态
// ---------------------------------------------------------------------------

export interface ReviewPageProps {
  /**
   * 测试接缝：SSE 传输工厂。生产不传 → `createFetchEventSource`（fetch + Bearer 头，**不是**
   * 原生 `EventSource`，见 R24）。这个口子只为了测试能塞一个假的 `EventSourceLike` 断言
   * `done` 的副作用，与 `useSseWithPollingFallback` 自己的接缝一致。
   */
  createEventSource?: EventSourceFactory;
  /** 测试接缝：轮询兜底间隔（毫秒）。 */
  pollIntervalMs?: number;
}

export function ReviewPage({ createEventSource, pollIntervalMs }: ReviewPageProps = {}) {
  const params = useParams<{ documentId: string }>();
  const documentId = params.documentId ?? "";
  if (!documentId) return <ReviewMissingState />;
  // `key`：换文档必须让 `useReducer` 的初始化器重跑——reducer 的 init 一个组件实例只跑一次，
  // 不换 key 就会把 A 卷的 state 带进 B 卷。
  return (
    <ReviewLoader
      documentId={documentId}
      key={documentId}
      createEventSource={createEventSource}
      pollIntervalMs={pollIntervalMs}
    />
  );
}

interface ReviewLoaderProps {
  documentId: string;
  createEventSource?: EventSourceFactory;
  pollIntervalMs?: number;
}

function ReviewLoader({ documentId, createEventSource, pollIntervalMs }: ReviewLoaderProps) {
  const review = useDocumentReview(documentId);

  if (review.isPending) return <ReviewLoadingState />;

  if (review.isError) {
    // 404/403 是**终态**：文档不存在，或不属于当前租户。跨租户和"查不到"在界面上必须是同一
    // 种呈现（不泄露"这个 id 存在但不是你的"），所以两者都落到同一页。
    if (isMissingDocumentError(review.error)) return <ReviewMissingState />;
    const apiError = toReviewApiError(review.error);
    return (
      <ReviewErrorState
        detail={apiError.detail}
        onRetry={() => {
          void review.refetch();
        }}
      />
    );
  }

  return (
    <ReviewSession
      documentId={documentId}
      payload={review.data}
      createEventSource={createEventSource}
      pollIntervalMs={pollIntervalMs}
    />
  );
}

function ReviewLoadingState() {
  return (
    <div className="review-layout review-loading" role="status">
      <p>正在加载审核结果…</p>
    </div>
  );
}

function ReviewMissingState() {
  return (
    <div className="review-layout review-loading">
      <div className="review-notice-panel">
        <h2>找不到这份试卷</h2>
        <p>它可能已被删除，或者不属于当前账号。请回到上传工作台重新选择。</p>
        <Link className="btn" to="/">
          返回上传工作台
        </Link>
      </div>
    </div>
  );
}

function ReviewErrorState({ detail, onRetry }: { detail: string; onRetry: () => void }) {
  return (
    <div className="review-layout review-loading">
      <div className="review-notice-panel">
        <h2>审核结果加载失败</h2>
        <p>{detail}</p>
        <button type="button" className="btn" onClick={onRetry}>
          重试
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 会话：state + contexts + 全部落库编排
// ---------------------------------------------------------------------------

interface ReviewSessionProps {
  documentId: string;
  payload: ReviewDocumentPayload;
  createEventSource?: EventSourceFactory;
  pollIntervalMs?: number;
}

function ReviewSession({
  documentId,
  payload,
  createEventSource,
  pollIntervalMs,
}: ReviewSessionProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const stageRef = useRef<PageStageHandle>(null);
  // 09c §8.2 / §9.1：原生 confirm / prompt 换成共用对话框；保存 / 通过 / 入库的结果另弹 Toast。三个引用都恒稳定。
  const confirm = useConfirm();
  const prompt = usePrompt();
  const toast = useToast();

  // 首次注入：`initReviewState(payload)` 只跑一次（`ReviewLoader` 的 key 保证换文档即重挂）。
  const [state, rawDispatch] = useReducer(reviewReducer, payload, initReviewState);

  /**
   * reducer state 的同步镜像。
   *
   * 为什么需要：一次用户操作常常要「先算下一个状态、再据此决定发什么请求」（如
   * `ADOPT_ALL` → 有多少题变脏、`MOVE_QUESTION_TO_SECTION` → 是否真的换了节）。而
   * `useReducer` 的 dispatch 是异步的，handler 里读不到新 state。这里在 **render 期**赋值而不是
   * 放在 effect 里：赋值是幂等的（被并发渲染丢弃的那次赋的是同一个值），不存在
   * `reviewContexts.tsx` 里警告的那种"被丢弃的渲染推进了基准"的缝隙；而 effect 赋值会晚一拍，
   * 用户事件可能在 effect 之前到达，读到上一帧的 state。
   */
  const stateRef = useRef(state);
  stateRef.current = state;

  /**
   * 「上一次落库成功时的版本」——差异比较的基准。
   *
   * 初值就是 hydrate 出来的服务端版本；保存成功后推进到**发出去的那个对象**；重取（MERGE）后
   * 非脏题推进到服务端新版本。脏题的基线**不动**——等它真的保存成功再推，否则"改了一半被 SSE
   * 刷新"会假装已经保存过。
   *
   * 初值是 `state.questions` 的**一份拷贝**：基线会被逐题改写（保存成功、重取、10e 的待绑定图片回执），与 reducer
   * 的初始 state 共用同一个对象就等于在原地改 reducer 的 state。
   */
  const [initialBaseline] = useState(() => ({ ...state.questions }));
  const baselineRef = useRef<Record<string, ReviewQuestion>>(initialBaseline);
  /** 分节基线：只需三个可写字段，不是整份 `ReviewSection`。 */
  const sectionBaselineRef = useRef<Record<string, DocumentSectionPatchRequest>>(
    Object.fromEntries(Object.entries(state.sections).map(([id, section]) => [id, sectionFields(section)])),
  );
  /** 攒着待发的分节 PATCH（按分节合并），点保存或入库时逐个发。 */
  const pendingSectionsRef = useRef(new Map<string, DocumentSectionPatchRequest>());
  const [pendingSectionCount, setPendingSectionCount] = useState(0);
  /** 最后一次消费的 payload 身份——区分「首次 HYDRATE」与「重取后 MERGE」。 */
  const lastPayloadRef = useRef(payload);

  // 局部 UI 状态（跨刷新不存活，不进 reducer）
  const [sseNotice, setSseNotice] = useState("");
  const [editorError, setEditorError] = useState<ReviewApiError | null>(null);
  const [reextractingId, setReextractingId] = useState<string | null>(null);
  /** 单题「保存并通过此题」进行中——给按钮一个 disabled/文案状态，与批量入库互不干扰。 */
  const [approvingQuestion, setApprovingQuestion] = useState(false);
  /** 点了别的题、而当前这道题还没保存并通过：等教师选「留下 / 直接切换 / 保存并通过」。 */
  const [pendingSwitch, setPendingSwitch] = useState<{ fromId: string; toId: string } | null>(null);
  const [answerOpen, setAnswerOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [boundNumbers, setBoundNumbers] = useState<string[]>([]);
  const [bindError, setBindError] = useState<string | null>(null);
  /** 「设为共用材料」面板开着（10d §三）——非模态，内联在右栏顶上。 */
  const [materialCreateOpen, setMaterialCreateOpen] = useState(false);
  /** 有共用材料的请求在路上（建 / 改 / 拆），材料面板与建材料面板据此禁用按钮。 */
  const [materialBusy, setMaterialBusy] = useState(false);
  /** 有待绑定图片的请求在路上（绑定 / 忽略 / 撤销 / 新建材料再绑），绑定面板与「解除绑定」据此禁用按钮。 */
  const [looseBusy, setLooseBusy] = useState(false);
  /** 有合并请求在路上（不是同一道题 / 拆开 / 设为主版本，10f），右栏合并提示据此禁用按钮。 */
  const [mergeBusy, setMergeBusy] = useState(false);
  /** 「显示连线」（10e 视图菜单）：只记在本机，读写都包 try/catch（`reviewViewPrefs.ts`），默认开。 */
  const [showConnectors, setShowConnectors] = useState(readShowConnectors);
  const toggleConnectors = useCallback((next: boolean) => {
    setShowConnectors(next);
    writeShowConnectors(next);
  }, []);

  /**
   * 是否有模态对话框开着（答案导入 / 试卷详情）。
   *
   * Delete 监听器读它来决定放行：对话框开着时焦点常落到按钮/控件上（不满足下面的输入框排除），
   * 这时按 Delete/Backspace 会把**当前页的框选/资产**删掉并立即落库——一个藏在模态后面的破坏性
   * 动作。
   *
   * 判断依据用容器**自己持有的**这两个开关，而不是 DOM 嗅探（`[role="dialog"]` 之类）：这两个
   * 对话框开没开容器一清二楚，而 DOM 里还混着别的弹层/细节节点，按 DOM 判断反而更容易漏或误伤。
   * 用 ref 镜像则让监听器保持"挂一次就不重挂"（开/关对话框不重挂监听）。
   */
  const dialogOpenRef = useRef(false);
  dialogOpenRef.current = answerOpen || detailsOpen;

  const answerImport = useAnswerImportOrchestration();
  const importId = answerImport.result?.importId ?? "";

  const { mutateAsync: saveQuestionAsync } = useSaveQuestion(documentId);
  const { mutateAsync: batchUpdateAsync } = useBatchUpdateQuestions(documentId);
  const { mutateAsync: updateRegionsAsync } = useUpdateQuestionRegions(documentId);
  const { mutateAsync: deleteAssetAsync } = useDeleteQuestionAsset(documentId);
  const { mutateAsync: updateAssetAsync } = useUpdateQuestionAsset(documentId);
  const { mutateAsync: createQuestionAsync } = useCreateManualQuestion(documentId);
  const { mutateAsync: reExtractAsync } = useReExtractQuestion(documentId);
  const { mutateAsync: patchSectionAsync } = usePatchDocumentSection(documentId);
  const { mutateAsync: approveAsync, isPending: approving } = useApproveDocument(documentId);
  const { mutateAsync: deleteDocumentAsync } = useDeleteDocument(documentId);
  const { mutateAsync: bindAnswerAsync, isPending: binding } = useBindUnknownAnswer(
    documentId,
    importId,
  );
  const { mutateAsync: createMaterialAsync } = useCreateDocumentMaterial(documentId);
  const { mutateAsync: patchMaterialAsync } = usePatchDocumentMaterial(documentId);
  const { mutateAsync: deleteMaterialAsync } = useDeleteDocumentMaterial(documentId);
  const { mutateAsync: bindLooseImageAsync } = useBindLooseImage(documentId);
  const { mutateAsync: rebindLooseImageAsync } = useRebindLooseImage(documentId);
  const { mutateAsync: ignoreLooseImageAsync } = useIgnoreLooseImage(documentId);
  const { mutateAsync: unbindLooseImageAsync } = useUnbindLooseImage(documentId);
  const { mutateAsync: optOutMergeAsync } = useOptOutQuestionMerge();
  const { mutateAsync: setMergeMainAsync } = useSetQuestionMergeMain();

  /**
   * 落库函数集合的 ref。
   *
   * TanStack 的 `useMutation` 每次渲染返回**新对象**，把它的成员放进 `useCallback` 的依赖数组就会
   * 让这些回调（以及 `wrappedDispatch`、进而两个 context value）每帧换身份——双 Context 拆分
   * 当场失效。所以统一从 ref 里取最新引用（render 期赋值，理由同 `stateRef`）。
   */
  const opsRef = useRef({
    saveQuestionAsync,
    batchUpdateAsync,
    updateRegionsAsync,
    deleteAssetAsync,
    updateAssetAsync,
    createQuestionAsync,
    reExtractAsync,
    patchSectionAsync,
    approveAsync,
    deleteDocumentAsync,
    bindAnswerAsync,
    createMaterialAsync,
    patchMaterialAsync,
    deleteMaterialAsync,
    bindLooseImageAsync,
    rebindLooseImageAsync,
    ignoreLooseImageAsync,
    unbindLooseImageAsync,
    optOutMergeAsync,
    setMergeMainAsync,
    runAnswerImport: answerImport.run,
  });
  opsRef.current = {
    saveQuestionAsync,
    batchUpdateAsync,
    updateRegionsAsync,
    deleteAssetAsync,
    updateAssetAsync,
    createQuestionAsync,
    reExtractAsync,
    patchSectionAsync,
    approveAsync,
    deleteDocumentAsync,
    bindAnswerAsync,
    createMaterialAsync,
    patchMaterialAsync,
    deleteMaterialAsync,
    bindLooseImageAsync,
    rebindLooseImageAsync,
    ignoreLooseImageAsync,
    unbindLooseImageAsync,
    optOutMergeAsync,
    setMergeMainAsync,
    runAnswerImport: answerImport.run,
  };

  // ---- 稳定的编排回调（依赖里只有 rawDispatch / 稳定回调 / ref）-------------

  const syncPendingSections = useCallback(() => {
    setPendingSectionCount(pendingSectionsRef.current.size);
  }, []);

  /** 派发并**同步**拿到下一个 state（`reviewReducer` 是纯函数，预览与真正 reducer 结果一致）。 */
  const applyDispatch = useCallback(
    (action: ReviewAction): ReviewState => {
      const next = reviewReducer(stateRef.current, action);
      stateRef.current = next;
      rawDispatch(action);
      return next;
    },
    [rawDispatch],
  );

  /**
   * 把一批题目的改动落到服务端。
   *
   * - 一题、非批量 → 一条 `PATCH /questions/{id}`（只带脏字段）。
   * - 多题、或批量（「采纳全部」）→ **一条** `POST /questions/batch-update`，updates 逐题异构。
   *   绝不退化成 N 条 PATCH——这是 R22 的硬要求，也是「采纳全部」在 60 题卷子上的唯一可用形态。
   * - 框选（`PUT /questions/{id}/regions`）、资产删除/修改是题目之外的独立端点，按需跟在后面。
   *   它们各自幂等、彼此无依赖，所以顺序执行即可，不需要并发。
   */
  const persistQuestions = useCallback(
    async (
      questionIds: readonly string[],
      options: {
        batch: boolean;
        emptyMessage?: string;
        failureSuffix?: string;
        /** 09c §9.1：成功时另弹一条 Toast（原状态条文字照旧）。`toastEmpty`：没有题目差量时也弹（分节已保存 / 已通过）。 */
        toast?: boolean;
        toastEmpty?: boolean;
      },
    ): Promise<boolean> => {
      const ops = opsRef.current;
      const current = stateRef.current;
      const baseline = baselineRef.current;

      const pending: PendingPersist[] = [];
      for (const id of questionIds) {
        const question = current.questions[id];
        if (!question) continue;
        const base = baseline[id] ?? question;
        const body = buildQuestionPatch(question, base);
        const regions = sameBoxesByPage(question.regions, base.regions) ? null : question.regions;
        const answerRegions = sameBoxesByPage(question.answerRegions, base.answerRegions)
          ? null
          : question.answerRegions;
        const assets = buildAssetOps(question, base);
        if (
          Object.keys(body).length === 0 &&
          regions === null &&
          answerRegions === null &&
          assets.deletes.length === 0 &&
          assets.updates.length === 0
        ) {
          continue;
        }
        pending.push({
          questionId: id,
          sent: question,
          body,
          regions,
          answerRegions,
          assetDeletes: assets.deletes,
          assetUpdates: assets.updates,
        });
      }

      if (pending.length === 0) {
        // 传进来的题一题都没有可落库的改动 ⇒ 它们身上的脏标记已经是**陈旧的**（差异清单为空），
        // 一并收掉。否则「改了又改回去」这类回退会让「保存（1）」永远挂着，而保存又什么都不发。
        rawDispatch({ type: "CLEAR_DIRTY_FLAGS", questionIds: [...questionIds] });
        const message = options.emptyMessage ?? "没有需要保存的改动";
        rawDispatch({ type: "SET_SAVE_STATE", status: "saved", message });
        if (options.toast && options.toastEmpty) toast({ kind: "done", text: message });
        return true;
      }

      rawDispatch({ type: "SET_SAVE_STATE", status: "saving", message: "保存中…" });
      try {
        if (options.batch || pending.length > 1) {
          const updates: BatchQuestionUpdateItem[] = pending.map((item) => ({
            questionId: item.questionId,
            ...item.body,
          }));
          await ops.batchUpdateAsync({ updates });
        } else {
          const only = pending[0];
          if (only && Object.keys(only.body).length > 0) {
            await ops.saveQuestionAsync({ questionId: only.questionId, body: only.body });
          }
        }

        for (const item of pending) {
          if (item.regions) {
            await ops.updateRegionsAsync({
              questionId: item.questionId,
              body: { regions: item.regions.map(toRegionInput) },
            });
          }
          // 10e：答案区是同一个端点的另一个 part——只整段替换答案区，题框不动（反之亦然）。
          if (item.answerRegions) {
            await ops.updateRegionsAsync({
              questionId: item.questionId,
              body: { part: "answer", regions: item.answerRegions.map(toAnswerRegionInput) },
            });
          }
          for (const assetId of item.assetDeletes) {
            await ops.deleteAssetAsync({ questionId: item.questionId, assetId });
          }
          for (const update of item.assetUpdates) {
            await ops.updateAssetAsync({
              questionId: item.questionId,
              assetId: update.assetId,
              body: update.body,
            });
          }
        }

        for (const item of pending) {
          // 只有这一题在等待期间没被继续编辑（当前对象还是发出去的那个）才推进基线；否则基线
          // 落后于本地，下一轮保存会正确地再发一次差量。
          if (stateRef.current.questions[item.questionId] === item.sent) {
            baselineRef.current[item.questionId] = item.sent;
          }
        }
        rawDispatch({
          type: "CLEAR_DIRTY_FLAGS",
          questionIds: pending.map((item) => item.questionId),
        });
        const message = options.emptyMessage ?? `已保存 ${pending.length} 道题`;
        rawDispatch({ type: "SET_SAVE_STATE", status: "saved", message });
        if (options.toast) toast({ kind: "done", text: message });
        setEditorError(null);
        return true;
      } catch (error) {
        const apiError = toReviewApiError(error);
        // 「请求参数不合法」这种服务端原话教师看不出是哪道题——能定位就点名题号。
        const failed = failedQuestionNumbers(apiError, pending, current.questions);
        const reason =
          failed.length > 0 ? `第 ${failed.join("、")} 题没能保存（${apiError.detail}）` : apiError.detail;
        rawDispatch({
          type: "SET_SAVE_STATE",
          status: "error",
          message: options.failureSuffix ? `${reason}，${options.failureSuffix}` : reason,
        });
        // 题号冲突 / 并发冲突内联在编辑器上方——它必须贴着题号输入框，才能让教师立刻改。
        if (apiError.code === "duplicate_question_number" || apiError.code === "conflict") {
          setEditorError(apiError);
        }
        return false;
      }
    },
    [rawDispatch, toast],
  );

  /**
   * 标签落库落定后，收起这一题的脏标记。
   *
   * `ADD_TAG`/`REMOVE_TAG` 走 `editQuestion` 会把题标脏，但标签**不在** `buildQuestionPatch` 的
   * 差异清单里（它走 `PUT /questions/{id}/tags`）。于是纯标签改动在 `persistQuestions` 里算不出任何
   * 待发请求，保存内核的「清脏」分支根本走不到——脏标记就永远挂着：`保存（1）` 不消失（旁边却写着
   * 没有要保存的改动）、`入库` 每次都白跑一次空保存、并发 MERGE 因为「脏题保留本地版本」永远不采用
   * 服务端内容。所以标签写完后由这里显式收脏。
   *
   * 只在**没有别的待落库改动**时才收（`hasUnpersistedChanges`）：教师改了题干又挂标签，标签写成功
   * 不能把题干的脏标记一起抹掉，否则顶部保存会漏掉那次题干编辑。失败分支不回滚脏标记——编辑器已把
   * 本地标签回滚掉并在这里收尾，下一轮保存/重取会让状态收敛。
   */
  const settleQuestionTags = useCallback(
    (questionId: string) => {
      const question = stateRef.current.questions[questionId];
      if (!question) return;
      const base = baselineRef.current[questionId] ?? question;
      if (hasUnpersistedChanges(question, base)) return;
      rawDispatch({ type: "CLEAR_DIRTY_FLAGS", questionIds: [questionId] });
      rawDispatch({ type: "SET_SAVE_STATE", status: "saved", message: "标签已保存" });
    },
    [rawDispatch],
  );

  /**
   * 把回执里的「学科待确认」镜像进本地（10d §四）。回执缺这个字段（旧服务端）时不动本地值——
   * 不凭空推断服务端的状态。
   */
  const applySectionReviewFlag = useCallback(
    (sectionId: string, saved: { subjectNeedsReview?: boolean } | null | undefined) => {
      if (typeof saved?.subjectNeedsReview !== "boolean") return;
      rawDispatch({
        type: "SET_SECTION_SUBJECT_REVIEW",
        sectionId,
        subjectNeedsReview: saved.subjectNeedsReview,
      });
    },
    [rawDispatch],
  );

  /** 发掉攒着的分节 PATCH。返回发出去的节数；`null`＝有失败（调用方据此中止后续入库）。 */
  const flushSections = useCallback(async (): Promise<number | null> => {
    const entries = [...pendingSectionsRef.current.entries()];
    if (entries.length === 0) return 0;
    try {
      for (const [sectionId, body] of entries) {
        const saved = await opsRef.current.patchSectionAsync({ sectionId, body });
        applySectionReviewFlag(sectionId, saved);
        // 只有这次发出去的是**同一个对象**时才清账：等待期间教师又改了同一个节（pending 里换成
        // 了新对象）就保留新的，不能被这次回执顺手删掉。
        if (pendingSectionsRef.current.get(sectionId) === body) {
          pendingSectionsRef.current.delete(sectionId);
          // 基线记完整三字段：「学科待确认」的节发出去的体里没有 subject（见 `sectionPatchFrom`），
          // 但服务端的 subject 本来就没变，基线照旧是当前值。
          sectionBaselineRef.current[sectionId] = {
            ...sectionFields(stateRef.current.sections[sectionId] ?? fallbackSection(sectionId)),
            ...body,
          };
        }
      }
      syncPendingSections();
      return entries.length;
    } catch (error) {
      syncPendingSections();
      rawDispatch({
        type: "SET_SAVE_STATE",
        status: "error",
        message: toReviewApiError(error).detail,
      });
      return null;
    }
  }, [applySectionReviewFlag, rawDispatch, syncPendingSections]);

  /**
   * 确认一节的学科（10d §四「节标题显示『学科待确认』并可一键选定」）：**立即**把这一节当前的三个字段
   * PATCH 上去——请求体带 `subject`，服务端据此清掉「学科待确认」——再把回执里的标记镜像进本地。
   *
   * 两个入口：点「学科待确认」徽标（认可当前学科）；在「学科待确认」的节上改学科下拉（改了就是选定了，
   * 见 `wrappedDispatch`）。其余的分节改动照旧攒到保存时一起发。
   *
   * 这一节攒着的待发 PATCH 被这一次一并带上了（体是当前的全部字段），所以只要等待期间教师没再改它
   * （待发项还是发之前那一份），就顺手清账、推进基线。
   */
  const confirmSectionSubject = useCallback(
    async (sectionId: string) => {
      const section = stateRef.current.sections[sectionId];
      if (!section) return;
      const body = sectionFields(section);
      const pendingBefore = pendingSectionsRef.current.get(sectionId);
      rawDispatch({ type: "SET_SAVE_STATE", status: "saving", message: "正在确认学科…" });
      try {
        const saved = await opsRef.current.patchSectionAsync({ sectionId, body });
        applySectionReviewFlag(sectionId, saved);
        if (pendingSectionsRef.current.get(sectionId) === pendingBefore) {
          pendingSectionsRef.current.delete(sectionId);
          sectionBaselineRef.current[sectionId] = body;
        }
        syncPendingSections();
        rawDispatch({ type: "SET_SAVE_STATE", status: "saved", message: "学科已确认" });
      } catch (error) {
        rawDispatch({
          type: "SET_SAVE_STATE",
          status: "error",
          message: toReviewApiError(error).detail,
        });
      }
    },
    [applySectionReviewFlag, rawDispatch, syncPendingSections],
  );

  /**
   * 唯一的 dispatch 出口。
   *
   * 三个动作需要「派发之外还做点事」，都在这里拦截，**不动 `reviewMachine.ts`**：
   *
   * - 三个分节动作 → 攒待发 PATCH（分节在本阶段没有脏标记，落库必须显式触发一次保存）。
   * - `MOVE_QUESTION_TO_SECTION` → reducer 只改 `sectionId`、**不标脏**（T14 的实现如此），所以
   *   这里补一条 `MARK_QUESTION_DIRTY`：换节必须落库，不补的话顶部保存根本不会包含这道题。
   * - `ADOPT_ALL` → 采纳结果必须马上落库，且**只发一条**批量请求。
   */
  const wrappedDispatch = useCallback<Dispatch<ReviewAction>>(
    (action) => {
      switch (action.type) {
        case "RENAME_SECTION":
        case "SET_SECTION_SUBJECT":
        case "TOGGLE_SECTION_QUESTION_FLAG": {
          const sectionId = action.sectionId;
          const next = applyDispatch(action);
          const section = next.sections[sectionId];
          if (!section) return;
          const patch = sectionPatchFrom(section, sectionBaselineRef.current[sectionId]);
          // 改回原值（patch === null）就把这一节从待发集合里摘掉——否则「改了又改回去」也会
          // 发一次 PATCH，还会让"未保存"的提示一直挂着。
          if (patch) pendingSectionsRef.current.set(sectionId, patch);
          else pendingSectionsRef.current.delete(sectionId);
          syncPendingSections();
          // 10d §四：「学科待确认」的节上改了学科＝教师选定了学科，立即落库让服务端清掉标记
          // （否则徽标要一直挂到下一次点保存）。
          if (action.type === "SET_SECTION_SUBJECT" && section.subjectNeedsReview) {
            void confirmSectionSubject(sectionId);
          }
          return;
        }

        case "MOVE_QUESTION_TO_SECTION": {
          const before = stateRef.current;
          const previousSectionId = before.questions[action.questionId]?.sectionId;
          const next = applyDispatch(action);
          // reducer 的 `MOVE_QUESTION_TO_SECTION` 只改 `sectionId`、**不标脏**，也不重置
          // saveState（T14 的实现如此，换节却必须落库）。这里补一条 MARK_QUESTION_DIRTY：
          // 不补的话点顶部保存根本不会包含这道题，换节就是纯本地幻觉。
          if (next !== before && next.questions[action.questionId]?.sectionId !== previousSectionId) {
            applyDispatch({ type: "MARK_QUESTION_DIRTY", questionId: action.questionId });
          }
          return;
        }

        case "ADOPT_ALL": {
          const before = stateRef.current;
          const next = applyDispatch(action);
          // 没有任何可落定字段时 reducer 返回原 state（身份相同）——那就什么都不发。
          if (next === before) return;
          void persistQuestions([...next.dirtyQuestionIds], {
            batch: true,
            emptyMessage: "采纳完成",
          });
          return;
        }

        default:
          rawDispatch(action);
      }
    },
    [applyDispatch, confirmSectionSubject, persistQuestions, rawDispatch, syncPendingSections],
  );

  // ---- 重取 → MERGE ---------------------------------------------------------

  useEffect(() => {
    if (lastPayloadRef.current === payload) return;
    lastPayloadRef.current = payload;
    const before = stateRef.current;
    const merged = reviewReducer(before, { type: "MERGE_SERVER_QUESTIONS", payload });
    for (const id of merged.questionOrder) {
      // 脏题保留本地版本，基线因此不能动；非脏题的基线推进到服务端新版本。
      if (before.dirtyQuestionIds.has(id)) continue;
      const question = merged.questions[id];
      if (question) baselineRef.current[id] = question;
    }
    for (const id of merged.sectionOrder) {
      if (pendingSectionsRef.current.has(id)) continue; // 有未保存的分节改动 → 基线不动
      const section = merged.sections[id];
      if (section) sectionBaselineRef.current[id] = sectionFields(section);
    }
    stateRef.current = merged;
    rawDispatch({ type: "MERGE_SERVER_QUESTIONS", payload });
  }, [payload, rawDispatch]);

  // ---- SSE：done → 失效重取（取代旧系统两处 location.reload()）---------------

  const handleDocumentEvent = useCallback(
    (name: DocumentEventName, data: string) => {
      const notice = formatDocumentEvent(name, data);
      if (notice) setSseNotice(notice);
      if (name === "done") {
        // `useDocumentEvents` 只失效 `qk.documents()` 与进度查询（上传台的列表），审核组合 GET 是
        // 这一页自己的数据，得在这里失效。重取回来的 payload 由上面的 effect 用 MERGE 合并——
        // 选中项 / 当前页 / 缩放 / 滚动位置都不动，脏题保留本地版本，所以不会打断正在进行的编辑。
        void queryClient
          .invalidateQueries({ queryKey: qk.documentReview(documentId) })
          .then(() => {
            // 这行提示是「识别完成，正在刷新审核结果…」——刷新落定就该收起。不清的话它会一直挂在
            // 状态条旁边，成为一条永远不会消失的假实时消息（只有下一个 SSE 事件才会覆盖它）。
            // 比对当前值：期间若来了更新的提示（别的 SSE 帧），不要顺手把它抹掉。
            setSseNotice((current) => (current === notice ? "" : current));
          });
      }
    },
    [documentId, queryClient],
  );

  useDocumentEvents(documentId, {
    onEvent: handleDocumentEvent,
    createEventSource,
    pollIntervalMs,
  });

  // ---- 顶层动作 ------------------------------------------------------------

  const saveNow = useCallback(
    async (failureSuffix?: string, withToast = false): Promise<boolean> => {
      const flushed = await flushSections();
      if (flushed === null) return false;
      return persistQuestions([...stateRef.current.dirtyQuestionIds], {
        batch: false,
        emptyMessage: flushed > 0 ? "分节与题目已保存" : "没有需要保存的改动",
        failureSuffix,
        toast: withToast,
        toastEmpty: withToast && flushed > 0,
      });
    },
    [flushSections, persistQuestions],
  );

  /** 顶栏「保存」按钮：成功时另弹 Toast（入库前的那次自动保存不弹，免得和「已完成审核并入库」叠两条）。 */
  const saveFromButton = useCallback(() => {
    void saveNow(undefined, true);
  }, [saveNow]);

  const approveNow = useCallback(async () => {
    const current = stateRef.current;
    // 有待落库的东西先保存再入库：不保存的话服务端拿旧内容跑就绪校验，回一个 review_not_ready，
    // 教师看到的是"缺页"这种驴唇不对马嘴的提示。
    if (current.dirtyQuestionIds.size > 0 || pendingSectionsRef.current.size > 0) {
      // 保存失败就停（服务端会拿旧内容跑就绪校验），但必须说清楚「入库没进行」——以前只剩一句
      // 「请求参数不合法」，看上去就是点了没反应。
      const saved = await saveNow("入库没有进行，请先处理这些题再点「完成审核并入库」");
      if (!saved) return;
    }
    rawDispatch({ type: "SET_API_ERROR", error: null });
    rawDispatch({ type: "SET_SAVE_STATE", status: "saving", message: "正在提交入库…" });
    try {
      await opsRef.current.approveAsync();
      rawDispatch({
        type: "SET_SAVE_STATE",
        status: "saved",
        message: "已完成审核并入库",
      });
      toast({ kind: "done", text: "已完成审核并入库" });
    } catch (error) {
      const apiError = toReviewApiError(error);
      // 409 `review_not_ready` / `page_content_locked` 不是"保存失败"，是**还不能入库**：
      // 交给就绪提示条渲染缺页与非法题号（`extra` 里带着可跳转的 questionId），
      // 绝不吞成一句通用错误。其余错误才落到保存状态。
      if (apiError.code === "review_not_ready" || apiError.code === "page_content_locked") {
        rawDispatch({ type: "SET_API_ERROR", error: apiError });
        // 顺手把保存状态复位：这一支不是"保存失败"，但也不能让顶栏永远停在「正在提交入库…」
        // ——就绪提示条已经说明了为什么没进去，保存状态回到 idle（顶栏据此显示未保存/无改动）。
        rawDispatch({
          type: "SET_SAVE_STATE",
          status: "idle",
          message: "还不能入库，请按上方提示处理",
        });
      } else {
        rawDispatch({ type: "SET_SAVE_STATE", status: "error", message: apiError.detail });
      }
    }
  }, [rawDispatch, saveNow, toast]);

  // 「采纳全部…」只改草稿、没有网络往返——用一条提示告诉教师采纳了什么（或者什么都没有可采纳）。
  const adoptSeq = state.adoptNotice?.seq ?? 0;
  useEffect(() => {
    const notice = stateRef.current.adoptNotice;
    if (!notice) return;
    const label = notice.source === "text" ? "文字层" : "视觉";
    if (notice.questions === 0) {
      toast({ kind: "notice", text: "没有待处理的差异可以采纳" });
    } else {
      toast({
        kind: "done",
        text: `已采纳「${label}」：${notice.questions} 道题、${notice.fields} 处差异。还没保存，点顶部「保存」落库`,
        duration: 6000,
      });
    }
  }, [adoptSeq, toast]);

  /**
   * 选中一道题并在舞台上定位到它（10d §二.2）：左侧列表点题、键盘切题、漏题检查条、就绪提示条的
   * 「跳转修正」都走这一个出口。首段框滚到视口 20% 处 + 高亮脉冲；没有框的题由 `PageStage` 退回
   * 旧行为（跳到所在页页首）。
   */
  const revealQuestion = useCallback(
    (questionId: string, behavior: ScrollBehavior = "smooth") => {
      const question = stateRef.current.questions[questionId];
      if (!question) return;
      applyDispatch({ type: "SELECT_QUESTION", questionId, pageNumber: question.page });
      stageRef.current?.revealQuestion(questionId, behavior);
    },
    [applyDispatch],
  );

  /** 定位到某页某高度（漏题检查条里没有 questionId 的诊断），不改选中项。 */
  const revealPoint = useCallback((pageNumber: number, y: number | null) => {
    stageRef.current?.revealPoint(pageNumber, y);
  }, []);

  // ---- 深链 `?question={id}`（10f §五）：选中并定位；这份文档里没有这道题就忽略 ------------------------------

  const [searchParams] = useSearchParams();
  const linkedQuestionId = searchParams.get(REVIEW_QUESTION_PARAM);
  useEffect(() => {
    // 本组件只在审核组合取回来之后才挂载（见 `ReviewLoader`），这里跑到时题目已经在 state 里了。舞台的命令式句柄
    // 此时已挂好（子组件的 ref 先于父组件的 effect），定位照常在下一帧量 DOM。即时滚动：打开页面时不必看一段动画。
    if (!linkedQuestionId || !stateRef.current.questions[linkedQuestionId]) return;
    revealQuestion(linkedQuestionId, "auto");
  }, [linkedQuestionId, revealQuestion]);

  // ---- 共用材料（10d §三）：选中 / 改正文 / 移出 / 拆开 / 新建，全部立即落库 ----------------

  /** 选中一则材料（右栏换成材料面板）并把它的首段框定位到视口 20% 处——列表材料头的点击走这里。 */
  const revealMaterial = useCallback(
    (materialId: string) => {
      if (!stateRef.current.materials[materialId]) return;
      applyDispatch({ type: "SELECT_MATERIAL", materialId });
      stageRef.current?.revealMaterial(materialId);
    },
    [applyDispatch],
  );

  /** 材料面板的「返回题目」：清掉材料选中，右栏回到当前题的编辑器。 */
  const closeMaterial = useCallback(() => {
    rawDispatch({ type: "SELECT_MATERIAL", materialId: null });
  }, [rawDispatch]);

  /**
   * 材料请求的公共外壳：忙碌标记 + 保存状态文案 + 错误落到顶栏。材料没有本地脏态——每个动作都是一次
   * 立即的请求，回执（或删除成功）直接改本地，查询层随后失效审核组合让服务端给权威状态。
   */
  const runMaterialRequest = useCallback(
    async <T,>(pendingMessage: string, doneMessage: string, request: () => Promise<T>): Promise<T | null> => {
      setMaterialBusy(true);
      rawDispatch({ type: "SET_SAVE_STATE", status: "saving", message: pendingMessage });
      try {
        const result = await request();
        rawDispatch({ type: "SET_SAVE_STATE", status: "saved", message: doneMessage });
        return result;
      } catch (error) {
        rawDispatch({ type: "SET_SAVE_STATE", status: "error", message: toReviewApiError(error).detail });
        return null;
      } finally {
        setMaterialBusy(false);
      }
    },
    [rawDispatch],
  );

  const saveMaterialContent = useCallback(
    async (materialId: string, content: string) => {
      const saved = await runMaterialRequest("正在保存材料正文…", "材料正文已保存", () =>
        opsRef.current.patchMaterialAsync({ materialId, body: { content } }),
      );
      if (saved) rawDispatch({ type: "APPLY_SERVER_MATERIAL", material: saved });
    },
    [rawDispatch, runMaterialRequest],
  );

  /** 移出一道成员：`PATCH` 去掉它之后的完整成员表（整体替换）。最后一道不走这里（面板换成「拆开」）。 */
  const removeMaterialMember = useCallback(
    async (materialId: string, questionId: string) => {
      const material = stateRef.current.materials[materialId];
      if (!material) return;
      const questionIds = material.questionIds.filter((id) => id !== questionId);
      if (questionIds.length === 0 || questionIds.length === material.questionIds.length) return;
      const saved = await runMaterialRequest("正在移出…", "已移出共用材料", () =>
        opsRef.current.patchMaterialAsync({ materialId, body: { questionIds } }),
      );
      if (saved) rawDispatch({ type: "APPLY_SERVER_MATERIAL", material: saved });
    },
    [rawDispatch, runMaterialRequest],
  );

  /** 拆开：确认后 `DELETE`，材料删掉、成员回到普通题；右栏回到题目编辑器。 */
  const splitMaterial = useCallback(
    async (materialId: string) => {
      const material = stateRef.current.materials[materialId];
      if (!material) return;
      const confirmed = await confirm({
        title: "拆开共用材料",
        message: `拆开这则共用材料？材料正文会删除，${material.questionIds.length} 道小题回到普通题（题目本身不受影响）。`,
        confirmLabel: "拆开",
        tone: "danger",
      });
      if (!confirmed) return;
      const done = await runMaterialRequest("正在拆开…", "已拆开共用材料", async () => {
        await opsRef.current.deleteMaterialAsync(materialId);
        return true;
      });
      if (done) rawDispatch({ type: "REMOVE_MATERIAL", materialId });
    },
    [confirm, rawDispatch, runMaterialRequest],
  );

  const openMaterialCreate = useCallback(() => setMaterialCreateOpen(true), []);
  const closeMaterialCreate = useCallback(() => setMaterialCreateOpen(false), []);

  /** 「设为共用材料」：`POST` 后把回执并进本地、选中并定位新材料，面板收起。 */
  const createMaterial = useCallback(
    async (sectionId: string, input: { content: string; questionIds: string[] }) => {
      const saved = await runMaterialRequest("正在创建共用材料…", "已设为共用材料", () =>
        opsRef.current.createMaterialAsync({
          sectionId,
          content: input.content,
          questionIds: input.questionIds,
        }),
      );
      if (!saved) return;
      applyDispatch({ type: "APPLY_SERVER_MATERIAL", material: saved });
      setMaterialCreateOpen(false);
      revealMaterial(saved.id);
    },
    [applyDispatch, revealMaterial, runMaterialRequest],
  );

  // ---- 待绑定图片（10e §四.1）：绑到题 / 绑成材料的图 / 忽略 / 撤销，全部立即落库 ------------------------

  /** 定位到一张待绑定图片并打开它的绑定面板——漏题检查条、就绪提示条都走这里（页面上点框只打开、不滚动）。 */
  const revealLooseImage = useCallback(
    (looseImageId: string) => {
      if (!stateRef.current.looseImages[looseImageId]) return;
      applyDispatch({ type: "SELECT_LOOSE_IMAGE", looseImageId });
      stageRef.current?.revealLooseImage(looseImageId);
    },
    [applyDispatch],
  );

  /** 绑定面板的「返回题目」。 */
  const closeLooseImage = useCallback(() => {
    rawDispatch({ type: "SELECT_LOOSE_IMAGE", looseImageId: null });
  }, [rawDispatch]);

  /**
   * 回执落本地：`APPLY_SERVER_LOOSE_IMAGE` 把绑定建出（或删掉）的那张图同步到归属的题上；**基线同步同一处变化**——
   * 那张图是服务端自己建 / 删的，不是本地待落库的改动。不同步的话，撤销之后（本地没了、基线还在）下一次保存会去
   * `DELETE` 一张服务端已经删掉的图。只动增删的那一张，这道题别的未保存编辑（基线落后的部分）原样保留。
   */
  const applyLooseImageReceipt = useCallback(
    (receipt: WireLooseImage): ReviewState => {
      const before = stateRef.current;
      const previous = before.looseImages[receipt.id];
      const next = applyDispatch({ type: "APPLY_SERVER_LOOSE_IMAGE", looseImage: receipt });
      const owners = new Set(
        [previous?.boundQuestionId, receipt.boundQuestionId].filter((id): id is string => Boolean(id)),
      );
      for (const questionId of owners) {
        const was = before.questions[questionId];
        const now = next.questions[questionId];
        const base = baselineRef.current[questionId];
        if (!was || !now || !base || was.assets === now.assets) continue;
        const nowIds = new Set(now.assets.map((asset) => asset.id));
        const wasIds = new Set(was.assets.map((asset) => asset.id));
        const baseIds = new Set(base.assets.map((asset) => asset.id));
        baselineRef.current[questionId] = {
          ...base,
          assets: [
            ...base.assets.filter((asset) => nowIds.has(asset.id) || !wasIds.has(asset.id)),
            ...now.assets.filter((asset) => !wasIds.has(asset.id) && !baseIds.has(asset.id)),
          ],
        };
      }
      return next;
    },
    [applyDispatch],
  );

  /**
   * 待绑定图片请求的公共外壳（同 `runMaterialRequest`）。409 `loose_image_status_conflict`＝别处已经处理过这张图、
   * 本地是旧的：错误照常说出来，并重取一次让服务端给权威状态。只按 `code` 分支。
   */
  const runLooseRequest = useCallback(
    async <T,>(pendingMessage: string, doneMessage: string, request: () => Promise<T>): Promise<T | null> => {
      setLooseBusy(true);
      rawDispatch({ type: "SET_SAVE_STATE", status: "saving", message: pendingMessage });
      try {
        const result = await request();
        rawDispatch({ type: "SET_SAVE_STATE", status: "saved", message: doneMessage });
        return result;
      } catch (error) {
        const apiError = toReviewApiError(error);
        if (apiError.code === LOOSE_IMAGE_STATUS_CONFLICT) {
          void queryClient.invalidateQueries({ queryKey: qk.documentReview(documentId) });
        }
        rawDispatch({ type: "SET_SAVE_STATE", status: "error", message: apiError.detail });
        return null;
      } finally {
        setLooseBusy(false);
      }
    },
    [documentId, queryClient, rawDispatch],
  );

  /**
   * 绑定 / 改绑成功之后：回执落本地（`applyLooseImageReceipt`），再决定右栏看什么——
   *
   * - 落成一道题的题图 → **选中绑定建出的那张图**（右栏回到题目编辑器、图片画廊展开到它、页面上是它的编辑框），不滚动；
   * - 绑到本节一则已有材料（`{materialId}`）→ 打开那则材料的面板（缩略图就在里面）；
   * - 勾了几道题（`{questionIds}`，决策 37）→ 停在这张图的绑定面板上（显示已绑定到哪几道题、右侧连线加粗）。材料可能是
   *   服务端这次新建的，本地要等失效重取回来才有它；不管重取先到还是回执先到，右栏都停在同一处，面板随之预勾材料的成员。
   *
   * 「待绑定图片 N」随回执立刻减一。
   */
  const settleLooseBinding = useCallback(
    (receipt: WireLooseImage, target: LooseImageBindTarget) => {
      const next = applyLooseImageReceipt(receipt);
      const ownerId = receipt.boundQuestionId;
      const assetId = receipt.boundAssetId;
      const materialId = receipt.boundMaterialId;
      if (ownerId && assetId && next.questions[ownerId]?.assets.some((asset) => asset.id === assetId)) {
        applyDispatch({ type: "SELECT_ASSET", questionId: ownerId, assetId });
      } else if (target.kind === "material" && materialId && next.materials[materialId]) {
        applyDispatch({ type: "SELECT_MATERIAL", materialId });
      } else {
        applyDispatch({ type: "SELECT_LOOSE_IMAGE", looseImageId: receipt.id });
      }
    },
    [applyDispatch, applyLooseImageReceipt],
  );

  /** 待绑定的图 →「绑定到所选 N 题」/「设为已有共用材料的图」（`POST …/bind`）。 */
  const bindLooseImageNow = useCallback(
    async (looseImageId: string, target: LooseImageBindTarget) => {
      const shared = target.kind === "material" || target.questionIds.length > 1;
      const receipt = await runLooseRequest("正在绑定图片…", shared ? "已设为共用材料的图" : "图片已绑定到题目", () =>
        opsRef.current.bindLooseImageAsync({ looseImageId, body: looseBindBody(target) }),
      );
      if (receipt) settleLooseBinding(receipt, target);
    },
    [runLooseRequest, settleLooseBinding],
  );

  /** 已绑定的图 →「修改绑定」（`POST …/rebind`，服务端同一事务里删旧图、清理变空的材料、按新目标绑定）。 */
  const rebindLooseImageNow = useCallback(
    async (looseImageId: string, target: LooseImageBindTarget) => {
      const receipt = await runLooseRequest("正在修改绑定…", "已修改绑定", () =>
        opsRef.current.rebindLooseImageAsync({ looseImageId, body: looseBindBody(target) }),
      );
      if (receipt) settleLooseBinding(receipt, target);
    },
    [runLooseRequest, settleLooseBinding],
  );

  /** 忽略（不是题目内容）：成功后收起面板。 */
  const ignoreLooseImageNow = useCallback(
    async (looseImageId: string) => {
      const receipt = await runLooseRequest("正在忽略这张图…", "已忽略这张图", () =>
        opsRef.current.ignoreLooseImageAsync(looseImageId),
      );
      if (!receipt) return;
      applyLooseImageReceipt(receipt);
      applyDispatch({ type: "SELECT_LOOSE_IMAGE", looseImageId: null });
    },
    [applyDispatch, applyLooseImageReceipt, runLooseRequest],
  );

  /**
   * 「解除绑定」/「撤销忽略」（题目图片画廊、材料面板、绑定面板、选中那张图时按 Delete）：图片回到待绑定，打开它的
   * 绑定面板让教师接着决定它属于谁。
   */
  const unbindLooseImageNow = useCallback(
    async (looseImageId: string) => {
      const ignored = stateRef.current.looseImages[looseImageId]?.status === "ignored";
      const receipt = await runLooseRequest(
        ignored ? "正在撤销忽略…" : "正在解除绑定…",
        ignored ? "已撤销忽略" : "已解除绑定",
        () => opsRef.current.unbindLooseImageAsync(looseImageId),
      );
      if (!receipt) return;
      applyLooseImageReceipt(receipt);
      applyDispatch({ type: "SELECT_LOOSE_IMAGE", looseImageId });
    },
    [applyDispatch, applyLooseImageReceipt, runLooseRequest],
  );

  // ---- 同一道题合并显示（10f §六）：不是同一道题 / 拆开 / 设为主版本，全部立即落库 ---------------------------

  /**
   * 合并请求的公共外壳（同 `runMaterialRequest`）。409 `conflict`＝题已经不在合并组里（别处拆开了、本地是旧的）：
   * 错误照常说出来，并重取一次让服务端给权威状态。只按 `code` 分支。成功后的失效由 mutation 自己做。
   */
  const runMergeRequest = useCallback(
    async <T,>(pendingMessage: string, doneMessage: string, request: () => Promise<T>): Promise<T | null> => {
      setMergeBusy(true);
      rawDispatch({ type: "SET_SAVE_STATE", status: "saving", message: pendingMessage });
      try {
        const result = await request();
        rawDispatch({ type: "SET_SAVE_STATE", status: "saved", message: doneMessage });
        return result;
      } catch (error) {
        const apiError = toReviewApiError(error);
        if (apiError.code === "conflict") {
          void queryClient.invalidateQueries({ queryKey: qk.documentReview(documentId) });
        }
        rawDispatch({ type: "SET_SAVE_STATE", status: "error", message: apiError.detail });
        return null;
      } finally {
        setMergeBusy(false);
      }
    },
    [documentId, queryClient, rawDispatch],
  );

  /**
   * 「不是同一道题」（入库前，有 `mergeTarget`）/「拆开」（入库后，在组里）——同一个端点。两者都**不能撤销**（以后不再
   * 自动合并，没有撤销端点），所以先确认。成功后回执落本地：提示换成「已标为不是同一道题」，选中项不动。
   */
  const optOutMergeNow = useCallback(
    async (questionId: string) => {
      const question = stateRef.current.questions[questionId];
      if (!question) return;
      const merged = question.merge !== null;
      const confirmed = await confirm(
        merged
          ? {
              title: "拆开合并卡片",
              message: "把这道题从题库的合并卡片里拆出来？它会单独成卡，以后也不再自动合并（不能撤销）。",
              confirmLabel: "拆开",
              tone: "danger",
            }
          : {
              title: "不是同一道题",
              message: "标为不是同一道题？入库后它单独成卡，以后也不再自动合并（不能撤销）。",
              confirmLabel: "标为不是同一道题",
              tone: "danger",
            },
      );
      if (!confirmed) return;
      const receipt = await runMergeRequest(
        merged ? "正在拆开…" : "正在标为不是同一道题…",
        merged ? "已拆开，这道题单独成卡" : "已标为不是同一道题",
        () => opsRef.current.optOutMergeAsync(questionId),
      );
      if (receipt) rawDispatch({ type: "APPLY_SERVER_QUESTION_MERGE", question: receipt });
    },
    [confirm, rawDispatch, runMergeRequest],
  );

  /** 「设为主版本」：题库卡片、组卷、生成变式改用这一份，之后新来的一份不再自动换（可再换回，不必确认）。 */
  const setMergeMainNow = useCallback(
    async (questionId: string) => {
      const receipt = await runMergeRequest("正在设为主版本…", "已设为主版本", () =>
        opsRef.current.setMergeMainAsync(questionId),
      );
      if (receipt) rawDispatch({ type: "APPLY_SERVER_QUESTION_MERGE", question: receipt });
    },
    [rawDispatch, runMergeRequest],
  );

  /**
   * 点来源链接跳到另一份原卷之前：有未保存的改动（脏题 / 攒着的分节）就问一句——站内跳转会卸掉这一页，改动随之丢失。
   * 读 ref；`confirm`（`useConfirm`）引用恒稳定，所以回调引用也恒稳定。09c 起异步。
   */
  const confirmLeaveForSource = useCallback(async () => {
    const unsaved = stateRef.current.dirtyQuestionIds.size > 0 || pendingSectionsRef.current.size > 0;
    if (!unsaved) return true;
    return confirm({
      title: "打开另一份原卷",
      message: "还有未保存的改动，打开另一份原卷会丢掉它们。仍然打开？",
      confirmLabel: "仍然打开",
      tone: "danger",
    });
  }, [confirm]);

  const manualInsert = useCallback(async () => {
    const current = stateRef.current;
    const selected = current.selectedQuestionId
      ? current.questions[current.selectedQuestionId]
      : undefined;
    const sectionId = selected?.sectionId ?? current.sectionOrder[0];
    if (!sectionId) {
      rawDispatch({ type: "SET_SAVE_STATE", status: "error", message: "本卷还没有分节，无法补题" });
      return;
    }
    // 在「题号空缺处插入」：把该节**第一个缺号**预填进 prompt（验收 27）。补题最常见的场景就是
    // 识别漏了一题，让教师每次手敲缺号既慢又容易敲成下一个冲突号。09c 起用 `usePrompt` 的「手动补题」
    // 输入框（替掉原生 `window.prompt`），**带默认值**——空串时才需要教师自己填。
    const suggestedNumber = current.sections[sectionId]?.missingNumbers[0];
    const typed = await prompt({
      title: "手动补题",
      label: "新题的题号（与该节已有题号冲突会被服务端拒绝）",
      defaultValue: suggestedNumber === undefined ? "" : String(suggestedNumber),
      confirmLabel: "补题",
    });
    if (typed === null) return;
    const number = typed.trim();
    if (!number) return;
    const pageNumber = current.currentPage;
    rawDispatch({ type: "SET_SAVE_STATE", status: "saving", message: "正在补题…" });
    try {
      await opsRef.current.createQuestionAsync({
        number,
        sectionId,
        pageNumber,
        // 新题先给一个"页面中上部"的默认框，教师再去舞台上调整——补的是题目，不是几何。
        bbox: defaultRegionBBox(selected?.regions ?? [], pageNumber),
        type: "answer",
        stem: "",
        answer: "",
        analysis: "",
        score: 0,
      });
      rawDispatch({ type: "SET_SAVE_STATE", status: "saved", message: "已补题，正在刷新…" });
      // 重新取数，而不是本地伪造一道题：id、序号、统计全在服务端，MERGE 会把新题并进来。
      await queryClient.invalidateQueries({ queryKey: qk.documentReview(documentId) });
    } catch (error) {
      const apiError = toReviewApiError(error);
      rawDispatch({ type: "SET_SAVE_STATE", status: "error", message: apiError.detail });
      if (apiError.code === "duplicate_question_number" || apiError.code === "conflict") {
        setEditorError(apiError);
      }
    }
  }, [documentId, prompt, queryClient, rawDispatch]);

  const reExtractSelected = useCallback(async () => {
    const questionId = stateRef.current.selectedQuestionId;
    if (!questionId) return;
    setReextractingId(questionId);
    try {
      // **顺序是契约要求的**：re-extract 没有请求体，识别什么完全由服务端已保存的
      // `question_regions` 决定（见文件头）。先把当前框选 PUT 上去，否则"调整框选后再识别"
      // 识别的还是旧框。
      const saved = await persistQuestions([questionId], {
        batch: false,
        emptyMessage: "框选已保存",
      });
      if (!saved) return;
      // 清脏让 MERGE 接受服务端回来的新内容。**不派发 `REEXTRACT_FINISHED`**：那个动作的本地合并
      // 会把 `approved` 的题降级回 `pending`（T14 交接点），而重识别的结果本来就是服务端权威，
      // 重取一次即可。这里因此刻意不用 reducer 的 `reextract` 槽，用局部的 in-flight 状态。
      rawDispatch({ type: "CLEAR_DIRTY_FLAGS", questionIds: [questionId] });
      await opsRef.current.reExtractAsync(questionId);
      rawDispatch({ type: "SET_SAVE_STATE", status: "saved", message: "已提交重识别，正在刷新…" });
      await queryClient.invalidateQueries({ queryKey: qk.documentReview(documentId) });
    } catch (error) {
      rawDispatch({
        type: "SET_SAVE_STATE",
        status: "error",
        message: toReviewApiError(error).detail,
      });
    } finally {
      setReextractingId(null);
    }
  }, [documentId, persistQuestions, queryClient, rawDispatch]);

  const removeAllFromBank = useCallback(async () => {
    const current = stateRef.current;
    const targets = current.questionOrder.filter(
      (id) => current.questions[id]?.status === "approved",
    );
    if (targets.length === 0) {
      rawDispatch({ type: "SET_SAVE_STATE", status: "saved", message: "没有已入库的题目" });
      return;
    }
    if (
      !(await confirm({
        title: "全部移出题库",
        message: `把 ${targets.length} 道已入库题目全部移出题库？识别内容会保留。`,
        confirmLabel: "全部移出",
        tone: "danger",
      }))
    )
      return;
    rawDispatch({ type: "BULK_STARTED", action: "remove_all_from_bank" });
    try {
      const result = await opsRef.current.batchUpdateAsync({
        updates: targets.map((id) => ({ questionId: id, status: "pending" as const })),
      });
      rawDispatch({
        type: "BULK_SUCCEEDED",
        action: "remove_all_from_bank",
        changed: result.updatedCount,
      });
      await queryClient.invalidateQueries({ queryKey: qk.documentReview(documentId) });
    } catch (error) {
      rawDispatch({ type: "BULK_FAILED", message: toReviewApiError(error).detail });
    }
  }, [confirm, documentId, queryClient, rawDispatch]);

  /**
   * 单题「保存并通过此题」：把这一题标为已入库并**立即落库**。
   *
   * 走的是既有的单题保存内核（`persistQuestions([id], {batch:false})`），差别只在于先派发一条
   * `PATCH_QUESTION_FIELD{field:"status"}` —— 这一步把题标脏、`buildQuestionPatch` 因此带上
   * `status:"approved"`，服务端顺手清掉 `needs_human_review`（0002 迁移的互斥约束）。草稿里
   * 那些还没保存的字段会被同一条 PATCH 一起带上去，所以「改完题干直接点通过」不会漏字段。
   *
   * dispatch 不能等：`useReducer` 是异步的，而 `persistQuestions` 读 `stateRef`。所以用
   * `applyDispatch`（派发的同时同步推进 `stateRef`，与删除键那条路径同一手法）。
   *
   * 返回「这道题现在是否已落库为通过」——键盘 `Enter` 据此决定要不要跳到下一道未通过的题
   * （落库失败时停在原题上，错误就贴在它的编辑器上方）。
   */
  const approveSelectedQuestion = useCallback(async (): Promise<boolean> => {
    const current = stateRef.current;
    const questionId = current.selectedQuestionId;
    const question = questionId ? current.questions[questionId] : undefined;
    if (!questionId || !question) return false;
    if (question.status === "approved" && !current.dirtyQuestionIds.has(questionId)) {
      rawDispatch({ type: "SET_SAVE_STATE", status: "saved", message: "本题已在题库中" });
      return true;
    }
    setApprovingQuestion(true);
    try {
      // 已通过、但之后又改过字段：不必再改 status，直接把这些修改落库。
      if (question.status !== "approved") {
        applyDispatch({
          type: "PATCH_QUESTION_FIELD",
          questionId,
          field: "status",
          value: "approved",
        });
      }
      return await persistQuestions([questionId], {
        batch: false,
        emptyMessage: "已通过此题",
        toast: true,
        toastEmpty: true,
      });
    } finally {
      setApprovingQuestion(false);
    }
  }, [applyDispatch, persistQuestions, rawDispatch]);

  /**
   * `Enter`：通过当前题，成功后选中下一道未通过的题（10d §二.3）。
   *
   * 可见顺序在**通过之前**拍下：「待审」筛选下刚通过的题会立刻从列表里消失，拿通过之后的顺序就找不到
   * 起点。落库期间教师已经切到别的题（↑/↓、点了列表）→ 不再替他跳。已通过的题直接去下一道。
   */
  const approveAndAdvance = useCallback(async () => {
    const before = stateRef.current;
    const questionId = before.selectedQuestionId;
    const question = questionId ? before.questions[questionId] : undefined;
    if (!questionId || !question) return;
    const order = questionListOrder(before);
    if (question.status !== "approved" || before.dirtyQuestionIds.has(questionId)) {
      const approved = await approveSelectedQuestion();
      if (!approved || stateRef.current.selectedQuestionId !== questionId) return;
    }
    const next = nextUnapprovedQuestionId(stateRef.current, order, questionId);
    if (next) revealQuestion(next);
  }, [approveSelectedQuestion, revealQuestion]);

  /**
   * 左侧列表点了别的题：当前这道题还没保存并通过（有未保存的修改，或还没通过审核）→ 先问一声，
   * 不直接切走；已通过且没有未保存修改的题照旧直接切。键盘切题（↑↓ / J K / Enter）是教师明确的
   * 连续操作，不弹这个提示。
   */
  const requestSelectQuestion = useCallback(
    (toId: string) => {
      const current = stateRef.current;
      const fromId = current.selectedQuestionId;
      const from = fromId ? current.questions[fromId] : undefined;
      const onQuestion = fromId && !current.selectedMaterialId && !current.selectedLooseImageId;
      if (onQuestion && from && fromId !== toId && (from.status !== "approved" || current.dirtyQuestionIds.has(fromId))) {
        setPendingSwitch({ fromId, toId });
        return;
      }
      revealQuestion(toId);
    },
    [revealQuestion],
  );

  const saveAndSwitch = useCallback(async () => {
    const pending = pendingSwitch;
    if (!pending) return;
    const ok = await approveSelectedQuestion();
    // 保存失败（错误已贴在编辑器上方）或教师期间自己切走了：留在原地，不替他跳。
    if (!ok || stateRef.current.selectedQuestionId !== pending.fromId) {
      setPendingSwitch(null);
      return;
    }
    setPendingSwitch(null);
    revealQuestion(pending.toId);
  }, [approveSelectedQuestion, pendingSwitch, revealQuestion]);

  const discardAndSwitch = useCallback(() => {
    const pending = pendingSwitch;
    setPendingSwitch(null);
    if (pending) revealQuestion(pending.toId);
  }, [pendingSwitch, revealQuestion]);

  // ---- 键盘（全页唯一一个 keydown 监听）：删除框选 + 10d 切题 / 通过 -----------

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const intent = keyIntent(event.key);
      if (!intent) return;
      // 模态对话框（答案导入 / 试卷详情）开着时一律放行：焦点多在对话框的控件上，这时按删除键
      // 会隔着模态把当前页的框选/资产删掉并落库、按回车会隔着模态通过一道题。容器自己知道开没开，
      // 不靠 DOM 嗅探（见上方 ref）。
      if (dialogOpenRef.current) return;
      // 09c：确认 / 输入框（`useConfirm` / `usePrompt`）不归容器管，开没开容器不知道；它们锁焦点，按键的目标就在
      // 框里——按目标所在的模态层放行（原生 confirm / prompt 时代浏览器替我们挡住了这些按键）。
      if (event.target instanceof Element && event.target.closest('[aria-modal="true"]')) return;
      // 带修饰键的按键是别的意图（Shift+Delete 是剪切、Ctrl/Alt/Meta+… 是平台/输入法手势、
      // Shift+↑/↓ 是选区），已被上游 `preventDefault` 的事件、IME 组字中的按键也不再处理。
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.isComposing
      ) {
        return;
      }
      const target = event.target;
      // 输入框/多行文本/下拉/可编辑区里的按键归浏览器——否则在题干里退格会删框选、在题号框里
      // 按 ↓ 会切题、在解析里回车会通过这道题。09c：共用 Select 的按钮（aria-haspopup=listbox）与 portal 出去的列表
      // （role=listbox），以及「采纳全部…」的小菜单（role=menu）同样归控件自己。
      if (
        target instanceof Element &&
        target.closest(
          "input, textarea, select, [contenteditable], [role='listbox'], [aria-haspopup='listbox'], [role='menu']",
        )
      ) {
        return;
      }

      // 选中的是共用材料（右栏是材料面板）：删除键与回车都没有对象——不删题框、不通过题；
      // 方向键从材料头所在的位置往上 / 往下走（`questionNextToMaterial`）。
      const selectedMaterialId = stateRef.current.selectedMaterialId;
      if (selectedMaterialId) {
        if (intent !== "previous" && intent !== "next") return;
        const targetId = questionNextToMaterial(
          stateRef.current,
          selectedMaterialId,
          intent === "next" ? 1 : -1,
        );
        if (!targetId) return;
        event.preventDefault();
        revealQuestion(targetId, event.repeat ? "auto" : "smooth");
        return;
      }

      // 打开着待绑定图片的绑定面板（10e）：同理，删除键与回车没有对象；方向键从选中题往上 / 往下走（面板随之收起）。
      if (stateRef.current.selectedLooseImageId) {
        if (intent !== "previous" && intent !== "next") return;
        const current = stateRef.current;
        const targetId = adjacentQuestionId(current, current.selectedQuestionId, intent === "next" ? 1 : -1);
        if (!targetId) return;
        event.preventDefault();
        revealQuestion(targetId, event.repeat ? "auto" : "smooth");
        return;
      }

      if (intent === "delete") {
        const questionId = stateRef.current.selectedQuestionId;
        if (!questionId) return;
        const before = stateRef.current;
        // 10e：选中的题图是从待绑定图片绑过来的 → Delete＝解除绑定（图片回到待绑定），而不是删资产——直接删会让那张
        // 待绑定图片停在「已绑定」却找不到它的图。
        if (before.boxMode === "asset" && before.selectedAssetId) {
          const fromLoose = looseImagesByAssetId(before).get(before.selectedAssetId);
          if (fromLoose) {
            event.preventDefault();
            void unbindLooseImageNow(fromLoose.id);
            return;
          }
        }
        const next = reviewReducer(before, { type: "DELETE_SELECTED" });
        // 空操作（这一页本来就没有框 / 没选中资产）→ 不拦截按键、也不发请求。
        if (next === before) return;
        event.preventDefault();
        stateRef.current = next;
        rawDispatch({ type: "DELETE_SELECTED" });
        void persistQuestions([questionId], { batch: false, emptyMessage: "已删除" });
        return;
      }

      if (intent === "previous" || intent === "next") {
        const current = stateRef.current;
        const targetId = adjacentQuestionId(
          current,
          current.selectedQuestionId,
          intent === "next" ? 1 : -1,
        );
        // 到头了 → 不拦截（让浏览器照常处理这次方向键）。
        if (!targetId) return;
        event.preventDefault();
        // 按住方向键的自动连发用即时滚动：平滑滚动排队叠加只会让画面一直追不上。
        revealQuestion(targetId, event.repeat ? "auto" : "smooth");
        return;
      }

      // intent === "approve"
      if (event.repeat) return;
      if (
        target instanceof Element &&
        target.closest(ENTER_OWNED_BY_CONTROL) &&
        !target.closest(ENTER_APPROVES_ON)
      ) {
        return;
      }
      if (!stateRef.current.selectedQuestionId) return;
      event.preventDefault();
      void approveAndAdvance();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // 依赖里只有稳定值：state / 落库函数都从 ref 与稳定回调里取，监听器不会因为重渲染重挂。
  }, [approveAndAdvance, persistQuestions, rawDispatch, revealQuestion, unbindLooseImageNow]);

  /**
   * 批量「全部标记为已入库」：一次 `POST /questions/batch-update`，逐题 `status:"approved"`。
   *
   * 与 `removeAllFromBank` 对称（同一个批量生命周期、同一条端点），差别是目标集合取
   * 「当前加载的、还没入库的题」，reducer 侧用新的 `approve_all` 分支翻转本地状态。
   * 只发一条请求（R22）——绝不退化成 N 条单题 PATCH。
   */
  const approveAll = useCallback(async () => {
    const current = stateRef.current;
    const targets = current.questionOrder.filter(
      (id) => current.questions[id]?.status !== "approved",
    );
    if (targets.length === 0) {
      rawDispatch({ type: "SET_SAVE_STATE", status: "saved", message: "全部题目都已在题库中" });
      return;
    }
    if (
      !(await confirm({
        title: "全部标记为已入库",
        message: `把当前 ${targets.length} 道尚未入库的题目全部标记为已入库？`,
        confirmLabel: "全部标记",
      }))
    )
      return;
    rawDispatch({ type: "BULK_STARTED", action: "approve_all" });
    try {
      const result = await opsRef.current.batchUpdateAsync({
        updates: targets.map((id) => ({ questionId: id, status: "approved" as const })),
      });
      rawDispatch({
        type: "BULK_SUCCEEDED",
        action: "approve_all",
        changed: result.updatedCount,
      });
      await queryClient.invalidateQueries({ queryKey: qk.documentReview(documentId) });
    } catch (error) {
      rawDispatch({ type: "BULK_FAILED", message: toReviewApiError(error).detail });
    }
  }, [confirm, documentId, queryClient, rawDispatch]);

  const deleteDocumentNow = useCallback(    async (mode: DeleteDocumentMode) => {
      const message =
        mode === "with_questions"
          ? "删除这份试卷，并连同它识别出的题目一起删除？已入库的题目也会受影响，且不可恢复。"
          : "删除这份试卷的原始文件与页面图？题库里已入库的题目会保留。";
      if (!(await confirm({ title: "删除试卷", message, confirmLabel: "删除", tone: "danger" }))) return;
      rawDispatch({ type: "SET_SAVE_STATE", status: "saving", message: "正在删除…" });
      try {
        await opsRef.current.deleteDocumentAsync({ mode });
        navigate("/", { replace: true });
      } catch (error) {
        rawDispatch({
          type: "SET_SAVE_STATE",
          status: "error",
          message: toReviewApiError(error).detail,
        });
      }
    },
    [confirm, navigate, rawDispatch],
  );

  const submitAnswerImport = useCallback(
    async (file: File, overwrite: boolean) => {
      setBoundNumbers([]);
      setBindError(null);
      rawDispatch({ type: "ANSWER_IMPORT_STARTED" });
      const outcome = await opsRef.current.runAnswerImport(file, documentId, { overwrite });
      const stats = outcome.stats;
      if (outcome.status === "failed") {
        rawDispatch({
          type: "ANSWER_IMPORT_FINISHED",
          message: `导入失败：${outcome.error?.message ?? "请稍后重试"}`,
        });
        return;
      }
      const message = `答案导入完成：匹配 ${stats?.matchCount ?? 0} 题`;
      // 不伪造 `matches`：命中的答案已经写在服务端题目行上，重新取一次让 MERGE 带回来，
      // 这样"服务端到底写进去了什么"只有一个来源。
      rawDispatch({
        type: "ANSWER_IMPORT_BATCH",
        message,
        unknownNumbers: stats?.unknownNumbers ?? [],
        lowConfidenceNumbers: stats?.lowConfidenceNumbers ?? [],
        missingNumbers: stats?.missingNumbers ?? [],
      });
      rawDispatch({ type: "ANSWER_IMPORT_FINISHED", message });
      await queryClient.invalidateQueries({ queryKey: qk.documentReview(documentId) });
    },
    [documentId, queryClient, rawDispatch],
  );

  const bindNumber = useCallback(
    (number: string, questionId: string) => {
      setBindError(null);
      opsRef.current
        .bindAnswerAsync({ number, questionId, overwrite: false })
        .then(() => {
          setBoundNumbers((previous) =>
            previous.includes(number) ? previous : [...previous, number],
          );
          void queryClient.invalidateQueries({ queryKey: qk.documentReview(documentId) });
        })
        .catch((error: unknown) => {
          // 绑定失败必须说出来（旧实现静默吞掉），文案取 `detail`（给人看），判断仍只看 code。
          setBindError(toReviewApiError(error).detail);
        });
    },
    [documentId, queryClient],
  );

  // 对话框的候选题：直接用**已经拿到的**审核组负载拍平，不再单独打一次同样的 GET。
  const answerOptions = useMemo(() => flattenReviewQuestions(payload), [payload]);

  const openImport = useCallback(() => setAnswerOpen(true), []);
  const closeImport = useCallback(() => setAnswerOpen(false), []);
  const openDetails = useCallback(() => setDetailsOpen(true), []);
  const closeDetails = useCallback(() => setDetailsOpen(false), []);

  const busy =
    state.saveState.status === "saving" ||
    approving ||
    approvingQuestion ||
    state.bulk.action !== null;
  const approvedCount = state.questionOrder.filter(
    (id) => state.questions[id]?.status === "approved",
  ).length;
  /** 批量「全部标记为已入库」的目标数——菜单项的文案与禁用态都看它。 */
  const unapprovedCount = state.questionOrder.length - approvedCount;

  return (
    <ReviewStateProviders state={state} dispatch={wrappedDispatch}>
      <div className="review-layout">
        <header className="review-topbar no-print">
          <div className="review-title">
            <Link className="icon-btn" to="/" aria-label="返回上传工作台" title="返回上传工作台">
              <ArrowLeft size={16} />
            </Link>
            {/* 窄于约 1100px 时标题块跟着收缩、两行各自省略号，不再压到右侧按钮下面；完整文字在 title 里。 */}
            <div className="review-title-text">
              <strong title={state.document.name}>{state.document.name}</strong>
              {/* 09c §9.1：两行并成一行——文档类型 / 解析模式从原状态行挪到这行小字里。 */}
              <TitleMeta>
                第 {state.currentPage} 页 / 共 {state.pageOrder.length} 页 · {state.questionOrder.length} 题
                <DataStatusMeta />
              </TitleMeta>
            </div>
          </div>

          <DataProgress approved={approvedCount} />

          <div className="review-topbar-actions">
            <DataStatusActions
              busy={busy}
              unapprovedCount={unapprovedCount}
              onImportAnswers={openImport}
              onOpenDocumentDetails={openDetails}
              onRemoveAllFromBank={removeAllFromBank}
              onApproveAll={approveAll}
              onDeleteDocument={deleteDocumentNow}
              showConnectors={showConnectors}
              onToggleConnectors={toggleConnectors}
            />
            <DataSaveControls
              pendingSectionCount={pendingSectionCount}
              approving={approving}
              onSave={saveFromButton}
              onApprove={approveNow}
            />
          </div>
        </header>

        {/* 状态行只在有 SSE 提示或批量回执时出现（一条细行）。 */}
        {sseNotice || state.bulk.notice ? (
          <div className="review-status-row no-print">
            {sseNotice ? (
              <p className="review-sse-notice" data-sse-notice role="status">
                {sseNotice}
              </p>
            ) : null}
            <DataBulkNotice />
          </div>
        ) : null}

        <DataMissingCheckBar
          onRevealQuestion={revealQuestion}
          onRevealPoint={revealPoint}
          onRevealLooseImage={revealLooseImage}
        />

        <DataReadinessBanner
          documentId={documentId}
          onJumpToQuestion={revealQuestion}
          onJumpToLooseImage={revealLooseImage}
        />

        <LeaveQuestionDialog
          open={pendingSwitch !== null}
          questionNumber={pendingSwitch ? (state.questions[pendingSwitch.fromId]?.number ?? "") : ""}
          dirty={pendingSwitch ? state.dirtyQuestionIds.has(pendingSwitch.fromId) : false}
          approved={pendingSwitch ? state.questions[pendingSwitch.fromId]?.status === "approved" : false}
          busy={approvingQuestion}
          onStay={() => setPendingSwitch(null)}
          onDiscard={discardAndSwitch}
          onSaveAndApprove={() => void saveAndSwitch()}
        />

        <div className="review-body">
          <DataQuestionList
            onSelectQuestion={requestSelectQuestion}
            onConfirmSectionSubject={confirmSectionSubject}
            onSelectMaterial={revealMaterial}
            onSelectLooseImage={revealLooseImage}
          />
          <ViewPageStage stageRef={stageRef} showConnectors={showConnectors} />
          <div className="editor-column no-print">
            {/* 决策 39：选中题时双路差异在右栏最上方（冲突题默认展开），其后才是操作条、编辑器、本题图片。 */}
            <DataDiffPanel />
            {/* 10f §六：合并提示在差异面板之后、操作条之前（选中材料 / 绑定面板时让位）。 */}
            <DataMergeNotice
              busy={mergeBusy}
              onOptOut={optOutMergeNow}
              onSetMain={setMergeMainNow}
              confirmLeave={confirmLeaveForSource}
            />
            <DataLooseImagePanel
              busy={looseBusy}
              onBind={bindLooseImageNow}
              onRebind={rebindLooseImageNow}
              onIgnore={ignoreLooseImageNow}
              onUnbind={unbindLooseImageNow}
              onClose={closeLooseImage}
            />
            <DataMaterialEditor
              busy={materialBusy || looseBusy}
              onSaveContent={saveMaterialContent}
              onRemoveMember={removeMaterialMember}
              onSplit={splitMaterial}
              onSelectQuestion={revealQuestion}
              onClose={closeMaterial}
              onUnbindLooseImage={unbindLooseImageNow}
            />
            <DataEditorActions
              reextracting={reextractingId !== null}
              approvingQuestion={approvingQuestion}
              error={editorError}
              onManualInsert={manualInsert}
              onReExtract={reExtractSelected}
              onApproveQuestion={approveAndAdvance}
              onCreateMaterial={openMaterialCreate}
            />
            <DataMaterialCreatePanel
              open={materialCreateOpen}
              busy={materialBusy}
              onSubmit={createMaterial}
              onCancel={closeMaterialCreate}
            />
            <DataQuestionEditor onTagsSettled={settleQuestionTags} />
            <DataAssetGallery looseBusy={looseBusy} onUnbindLooseImage={unbindLooseImageNow} />
            <ViewCropPreview />
          </div>
        </div>

        <DocumentDetailsPanel open={detailsOpen} document={state.document} onClose={closeDetails} />

        <AnswerImportDialog
          open={answerOpen}
          targetDocumentId={documentId}
          targetDocumentName={state.document.name}
          questionOptions={answerOptions}
          optionsLoading={false}
          optionsError={false}
          isRunning={answerImport.isRunning}
          progress={answerImport.progress}
          result={answerImport.result}
          boundNumbers={boundNumbers}
          bindError={bindError}
          onClose={closeImport}
          onSubmit={(file, overwrite) => {
            void submitAnswerImport(file, overwrite);
          }}
          onBind={bindNumber}
          bindPending={binding}
        />
      </div>
    </ReviewStateProviders>
  );
}

// ---------------------------------------------------------------------------
// 数据侧面板（订阅 ReviewDataContext）
//
// 全部 `memo`（props 为空或极少变）——这是双 Context 拆分真正省下渲染的地方：拖拽一帧里
// `ReviewSession` 会重渲染，但这些组件因为 props 没变而被 React 跳过。
// ---------------------------------------------------------------------------

const DataProgress = memo(function DataProgress({ approved }: { approved: number }) {
  const { state } = useReviewData();
  const total = state.questionOrder.length;
  const percent = total === 0 ? 0 : Math.round((approved / total) * 100);
  return (
    <div className="review-progress">
      <span>入库进度</span>
      <div className="progress">
        <i style={{ width: `${percent}%` }} />
      </div>
      <b>
        {approved} / {total}
      </b>
    </div>
  );
});

interface DataSaveControlsProps {
  pendingSectionCount: number;
  approving: boolean;
  onSave: () => void;
  onApprove: () => void;
}

/** 保存状态前的标记（09c §9.1）：保存中 → running、已保存 → done、失败 → notice；空闲不画。 */
const SAVE_MARKS: Partial<Record<ReviewState["saveState"]["status"], StatusKind>> = {
  saving: "running",
  saved: "done",
  error: "notice",
};

const DataSaveControls = memo(function DataSaveControls({
  pendingSectionCount,
  approving,
  onSave,
  onApprove,
}: DataSaveControlsProps) {
  const { state } = useReviewData();
  const dirty = state.dirtyQuestionIds.size;
  const hasUnsaved = dirty > 0 || pendingSectionCount > 0;
  const hint = saveStateText(state, pendingSectionCount);
  const mark = SAVE_MARKS[state.saveState.status];
  return (
    <div className="header-actions review-save-controls">
      {mark ? <StatusMark kind={mark} label={hint} size={16} className="review-save-mark" /> : null}
      <span
        className={`review-save-state${state.saveState.status === "error" ? " danger" : ""}`}
        data-save-status={state.saveState.status}
        title={state.saveState.message || hint}
      >
        {hint}
      </span>
      <button
        type="button"
        className="btn btn-small"
        data-review-save
        disabled={state.saveState.status === "saving"}
        onClick={() => onSave()}
      >
        <Save size={14} /> 保存{dirty > 0 ? `（${dirty}）` : ""}
      </button>
      <button
        type="button"
        className="btn btn-small btn-primary"
        data-review-approve
        disabled={approving}
        title={hasUnsaved ? "有未保存的改动，会先保存再入库" : "完成审核并入库"}
        onClick={onApprove}
      >
        <Check size={14} /> 完成审核并入库
      </button>
    </div>
  );
});

/** 标题下那行小字里的文档类型 / 解析模式 / 统计（09c §9.1，原状态行左半）。 */
/** 标题下那行小字：会被省略号截断，`title` 同步成渲染出来的完整文字（里面有子组件拼的段落，只能读 DOM）。 */
function TitleMeta({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const text = (element.textContent ?? "").trim();
    if (element.title !== text) element.title = text;
  });
  return (
    <span ref={ref} className="review-title-meta">
      {children}
    </span>
  );
}

const DataStatusMeta = memo(function DataStatusMeta() {
  const { state } = useReviewData();
  return <ReviewStatusMeta document={state.document} stats={state.stats} />;
});

interface DataStatusActionsProps {
  busy: boolean;
  /** 还没入库的题数——批量「全部标记为已入库」的文案与禁用态。 */
  unapprovedCount: number;
  onImportAnswers: () => void;
  onOpenDocumentDetails: () => void;
  onRemoveAllFromBank: () => void;
  onApproveAll: () => void;
  onDeleteDocument: (mode: DeleteDocumentMode) => void;
  showConnectors: boolean;
  onToggleConnectors: (next: boolean) => void;
}

/** 顶栏右侧：「采纳全部…」、缩放、视图、更多（09c §9.1，原状态行右半）。 */
const DataStatusActions = memo(function DataStatusActions({
  busy,
  unapprovedCount,
  onImportAnswers,
  onOpenDocumentDetails,
  onRemoveAllFromBank,
  onApproveAll,
  onDeleteDocument,
  showConnectors,
  onToggleConnectors,
}: DataStatusActionsProps) {
  const { state, dispatch } = useReviewData();
  return (
    <ReviewStatusActions
      zoom={state.zoom}
      dispatch={dispatch}
      onImportAnswers={onImportAnswers}
      onOpenDocumentDetails={onOpenDocumentDetails}
      onRemoveAllFromBank={onRemoveAllFromBank}
      onApproveAll={onApproveAll}
      onDeleteDocument={onDeleteDocument}
      busy={busy}
      unapprovedCount={unapprovedCount}
      showConnectors={showConnectors}
      onToggleConnectors={onToggleConnectors}
    />
  );
});

/**
 * 批量操作的回执（「已将 N 道题移出题库」…）。
 *
 * reducer 早就算好了 `bulk.notice`/`bulk.showUnapprovedSummary`，但一直**没人渲染**——「全部移出
 * 题库」成功后的确认就此丢失，教师只看到列表里的入库标记消失，不知道是批量操作生效了还是刷新把
 * 状态吃掉了。挂在这里（批量入口所在的同一条状态行），紧挨着 SSE 提示。
 *
 * `showUnapprovedSummary` 是 `approve_without_review` 那条批量动作的回执附带项：除了入库了几道，
 * 还要告诉教师还剩几道没入库。本阶段的两条真入口是「全部标记为已入库」（`approve_all`，不带此项）
 * 与「全部移出题库」，但状态机里 `approve_without_review` 那条分支也渲染对，避免将来接线时再发现
 * "算出来了却没显示"。
 */
const DataBulkNotice = memo(function DataBulkNotice() {
  const { state } = useReviewData();
  if (!state.bulk.notice) return null;
  const unapproved = state.questionOrder.filter(
    (id) => state.questions[id]?.status !== "approved",
  ).length;
  return (
    <p className="review-bulk-notice" data-bulk-notice role="status">
      {state.bulk.notice}
      {state.bulk.showUnapprovedSummary && unapproved > 0 ? `（还有 ${unapproved} 道未入库）` : null}
    </p>
  );
});

const DataReadinessBanner = memo(function DataReadinessBanner({
  documentId,
  onJumpToQuestion,
  onJumpToLooseImage,
}: {
  documentId: string;
  onJumpToQuestion: (questionId: string) => void;
  onJumpToLooseImage: (looseImageId: string) => void;
}) {
  const { state } = useReviewData();
  if (!state.lastApiError) return null;
  return (
    <ReviewReadinessBanner
      error={state.lastApiError}
      documentId={documentId}
      onJumpToQuestion={onJumpToQuestion}
      looseImages={state.looseImages}
      onJumpToLooseImage={onJumpToLooseImage}
    />
  );
});

/**
 * 漏题检查条（10d §二.4）——状态行下方一行。数据侧：计数只随 `sectionGaps`/`diagnostics`/待绑定图片变，
 * 拖拽帧不重渲染；定位回调都是稳定引用。
 */
const DataMissingCheckBar = memo(function DataMissingCheckBar({
  onRevealQuestion,
  onRevealPoint,
  onRevealLooseImage,
}: {
  onRevealQuestion: (questionId: string) => void;
  onRevealPoint: (pageNumber: number, y: number | null) => void;
  onRevealLooseImage: (looseImageId: string) => void;
}) {
  const { state } = useReviewData();
  return (
    <MissingCheckBar
      state={state}
      onRevealQuestion={onRevealQuestion}
      onRevealPoint={onRevealPoint}
      onRevealLooseImage={onRevealLooseImage}
    />
  );
});

const DataQuestionList = memo(function DataQuestionList({
  onSelectQuestion,
  onConfirmSectionSubject,
  onSelectMaterial,
  onSelectLooseImage,
}: {
  /** 点题 → 选中 + 舞台定位（`revealQuestion`，稳定引用——memo 因此在拖拽帧里照样跳过）。 */
  onSelectQuestion: (questionId: string) => void;
  /** 点「学科待确认」→ 立即确认该节学科（`confirmSectionSubject`，稳定引用）。 */
  onConfirmSectionSubject: (sectionId: string) => void;
  /** 点共用材料的分组头 → 选中材料 + 定位（`revealMaterial`，稳定引用）。 */
  onSelectMaterial: (materialId: string) => void;
  /** 点左栏「题图绑定」的一张图 → 定位 + 打开绑定面板（`revealLooseImage`，稳定引用）。 */
  onSelectLooseImage: (looseImageId: string) => void;
}) {
  const { state, dispatch } = useReviewData();
  return (
    <QuestionList
      state={state}
      dispatch={dispatch}
      onSelectQuestion={onSelectQuestion}
      onConfirmSectionSubject={onConfirmSectionSubject}
      onSelectMaterial={onSelectMaterial}
      onSelectLooseImage={onSelectLooseImage}
    />
  );
});

/**
 * 共用材料面板（10d §三）——选中了材料时，右栏只显示它（题目那一侧的编辑器、画廊、差异面板、
 * 操作条都让位，见各自的 `selectedMaterialId` 判断）。回调都是容器里的稳定引用。
 */
const DataMaterialEditor = memo(function DataMaterialEditor({
  busy,
  onSaveContent,
  onRemoveMember,
  onSplit,
  onSelectQuestion,
  onClose,
  onUnbindLooseImage,
}: {
  busy: boolean;
  onSaveContent: (materialId: string, content: string) => Promise<void>;
  onRemoveMember: (materialId: string, questionId: string) => Promise<void>;
  onSplit: (materialId: string) => Promise<void>;
  onSelectQuestion: (questionId: string) => void;
  onClose: () => void;
  onUnbindLooseImage: (looseImageId: string) => Promise<void>;
}) {
  const { state } = useReviewData();
  const material = state.selectedMaterialId ? state.materials[state.selectedMaterialId] : undefined;
  if (!material) return null;
  const members = material.questionIds.flatMap((id) => {
    const question = state.questions[id];
    return question ? [question] : [];
  });
  return (
    <MaterialEditor
      key={material.id}
      material={material}
      sectionLabel={state.sections[material.sectionId]?.label ?? "未分节"}
      members={members}
      busy={busy}
      onSaveContent={(content) => void onSaveContent(material.id, content)}
      onRemoveMember={(questionId) => void onRemoveMember(material.id, questionId)}
      onSplit={() => void onSplit(material.id)}
      onSelectQuestion={onSelectQuestion}
      onClose={onClose}
      looseImagesByAssetId={looseImagesByAssetId(state)}
      onUnbindLooseImage={(looseImageId) => void onUnbindLooseImage(looseImageId)}
    />
  );
});

/**
 * 待绑定图片的绑定面板（10e §四.1、§八.2.2）——打开了某张图时右栏只显示它（题目编辑器、材料面板、画廊都让位）。勾选
 * 清单（`looseImageChoices`）、预勾（`looseImageDefaultSelection`）、本卷全部题目（卷面顺序）、本节材料都在这里从
 * 数据侧 state 解出来，面板本身只管勾选与展示。回调都是容器里的稳定引用。
 *
 * `key` 带上状态与当前目标：绑定 / 解除 / 撤销忽略之后、或重取回来（多题绑定新建的材料到了）目标变了，面板重新挂载，
 * 预勾跟着换成新的；同一状态下的普通重取不重挂，教师正勾着的不会被冲掉。
 */
const DataLooseImagePanel = memo(function DataLooseImagePanel({
  busy,
  onBind,
  onRebind,
  onIgnore,
  onUnbind,
  onClose,
}: {
  busy: boolean;
  onBind: (looseImageId: string, target: LooseImageBindTarget) => Promise<void>;
  onRebind: (looseImageId: string, target: LooseImageBindTarget) => Promise<void>;
  onIgnore: (looseImageId: string) => Promise<void>;
  onUnbind: (looseImageId: string) => Promise<void>;
  onClose: () => void;
}) {
  const { state } = useReviewData();
  const image = state.selectedLooseImageId ? state.looseImages[state.selectedLooseImageId] : undefined;
  if (!image) return null;
  const page = state.pageOrder.map((id) => state.pages[id]).find((item) => item?.pageNumber === image.pageNumber);
  const questions = questionsInPaperOrder(state).map((question) => ({
    question,
    sectionLabel: state.sections[question.sectionId]?.label ?? "未分节",
  }));
  const sectionId = looseImageSectionId(state, image);
  const section = sectionId ? (state.sections[sectionId] ?? null) : null;
  const sectionMaterials = state.materialOrder.flatMap((id) => {
    const material = state.materials[id];
    return material && material.sectionId === sectionId ? [material] : [];
  });
  const initialSelection = looseImageDefaultSelection(state, image);
  const mountKey = `${image.id}:${image.status}:${image.status === "bound" ? initialSelection.join(",") : ""}`;
  return (
    <LooseImagePanel
      key={mountKey}
      image={image}
      pageImageUrl={page?.imageUrl ?? null}
      choices={looseImageChoices(state, image)}
      initialSelection={initialSelection}
      questions={questions}
      section={section}
      sectionMaterials={sectionMaterials}
      boundLabel={looseImageTargetLabel(state, image)}
      busy={busy}
      onBind={(target) => void onBind(image.id, target)}
      onRebind={(target) => void onRebind(image.id, target)}
      onIgnore={() => void onIgnore(image.id)}
      onUnbind={() => void onUnbind(image.id)}
      onClose={onClose}
    />
  );
});

/**
 * 「设为共用材料」面板（10d §三）：列出当前题所在节的全部小题（按题号），当前题默认勾上。
 * `key={section.id}`：换到另一节的题时勾选重置。
 */
const DataMaterialCreatePanel = memo(function DataMaterialCreatePanel({
  open,
  busy,
  onSubmit,
  onCancel,
}: {
  open: boolean;
  busy: boolean;
  onSubmit: (sectionId: string, input: { content: string; questionIds: string[] }) => Promise<void>;
  onCancel: () => void;
}) {
  const { state } = useReviewData();
  if (!open || state.selectedMaterialId || state.selectedLooseImageId) return null;
  const question = state.selectedQuestionId ? state.questions[state.selectedQuestionId] : undefined;
  const section = question ? state.sections[question.sectionId] : undefined;
  if (!question || !section) return null;
  const inMaterial = new Set(Object.values(state.materials).flatMap((material) => material.questionIds));
  const candidates: MaterialCandidate[] = state.questionOrder
    .flatMap((id) => {
      const item = state.questions[id];
      return item && item.sectionId === section.id ? [item] : [];
    })
    .sort((a, b) => compareQuestionNumbers(a.number.trim(), b.number.trim()))
    .map((item) => ({ question: item, inMaterial: inMaterial.has(item.id) }));
  return (
    <MaterialCreatePanel
      key={section.id}
      section={section}
      candidates={candidates}
      initialSelected={[question.id]}
      busy={busy}
      onSubmit={(input) => void onSubmit(section.id, input)}
      onCancel={onCancel}
    />
  );
});

const DataQuestionEditor = memo(function DataQuestionEditor({
  onTagsSettled,
}: {
  onTagsSettled: (questionId: string) => void;
}) {
  const { state, dispatch } = useReviewData();
  if (state.selectedMaterialId || state.selectedLooseImageId) return null;
  const question = state.selectedQuestionId ? state.questions[state.selectedQuestionId] : undefined;
  if (!question) {
    return (
      <aside className="editor-panel">
        <p className="hint">从左侧列表里选一道题开始审核。</p>
      </aside>
    );
  }
  const section = state.sections[question.sectionId] ?? fallbackSection(question.sectionId);
  const sections = state.sectionOrder.flatMap((id) => {
    const item = state.sections[id];
    return item ? [item] : [];
  });
  return (
    <QuestionEditor
      question={question}
      section={section}
      sections={sections}
      grade={state.document.grade ?? null}
      dispatch={dispatch}
      onTagsSettled={onTagsSettled}
      documentId={state.document.id}
      currentPage={state.currentPage}
      pageNumbers={state.pageOrder.flatMap((id) => {
        const page = state.pages[id];
        return page ? [page.pageNumber] : [];
      })}
      boxMode={state.boxMode}
      selectedAssetId={state.selectedAssetId}
    />
  );
});

/**
 * 图片资产画廊——10d §二.5：默认折叠（`key` 按题，不跨题记忆）。教师在舞台上点中了本题的一张图片
 * （`boxMode === "asset"`）时展开，因为那一刻要改的就是它的用途/字母；之后不会被自动收起。
 */
const DataAssetGallery = memo(function DataAssetGallery({
  looseBusy,
  onUnbindLooseImage,
}: {
  looseBusy: boolean;
  /** 从待绑定图片绑过来的图的「解除绑定」（10e，稳定引用）。 */
  onUnbindLooseImage: (looseImageId: string) => Promise<void>;
}) {
  const { state, dispatch } = useReviewData();
  const question =
    state.selectedQuestionId && !state.selectedMaterialId && !state.selectedLooseImageId
      ? state.questions[state.selectedQuestionId]
      : undefined;
  if (!question) return null;
  const assetSelected =
    state.boxMode === "asset" &&
    state.selectedAssetId !== null &&
    question.assets.some((asset) => asset.id === state.selectedAssetId);
  return (
    <Disclosure
      key={question.id}
      className="editor-fold editor-fold-assets"
      dataKey="assets"
      initialOpen={assetSelected}
      revealKey={assetSelected ? state.selectedAssetId : null}
      summary={
        <>
          <span className="editor-fold-title">本题图片</span>
          <small>{question.assets.length ? `共 ${question.assets.length} 张` : "暂无图片"}</small>
        </>
      }
    >
      <AssetGallery
        question={question}
        selectedAssetId={state.selectedAssetId}
        dispatch={dispatch}
        looseImagesByAssetId={looseImagesByAssetId(state)}
        onUnbindLooseImage={(looseImageId) => void onUnbindLooseImage(looseImageId)}
        looseBusy={looseBusy}
      />
    </Disclosure>
  );
});

/**
 * 双路差异面板——10d §二.5：只在**冲突题**上默认展开。`key` 按题：开合与手工修正的草稿都不跨题
 * 残留（此前同一个实例在题与题之间复用，上一题打开的手工修正输入框会带到下一题）。
 */
const DataDiffPanel = memo(function DataDiffPanel() {
  const { state, dispatch } = useReviewData();
  const question =
    state.selectedQuestionId && !state.selectedMaterialId && !state.selectedLooseImageId
      ? state.questions[state.selectedQuestionId]
      : undefined;
  if (!question) return null;
  // 没有任何差异行就不占版面（DiffPanel 自己也会渲染空态，但那是它渲染之后才知道的）。
  if (question.fieldDiffs.length === 0) return null;
  return (
    <DiffPanel
      key={question.id}
      question={question}
      dispatch={dispatch}
      defaultExpanded={question.consistency === "conflict"}
    />
  );
});

/**
 * 同一道题合并显示（10f §六）——选中题时排在双路差异之后；这道题既不会合并、也不在组里、也没标过时不占版面。
 * 回调都是容器里的稳定引用（`memo` 因此在拖拽帧里照样跳过）。
 */
const DataMergeNotice = memo(function DataMergeNotice({
  busy,
  onOptOut,
  onSetMain,
  confirmLeave,
}: {
  busy: boolean;
  onOptOut: (questionId: string) => Promise<void>;
  onSetMain: (questionId: string) => Promise<void>;
  confirmLeave: () => Promise<boolean>;
}) {
  const { state } = useReviewData();
  const question =
    state.selectedQuestionId && !state.selectedMaterialId && !state.selectedLooseImageId
      ? state.questions[state.selectedQuestionId]
      : undefined;
  if (!question) return null;
  return (
    <MergeNotice
      question={question}
      busy={busy}
      onOptOut={() => void onOptOut(question.id)}
      onSetMain={() => void onSetMain(question.id)}
      confirmLeave={confirmLeave}
    />
  );
});

interface DataEditorActionsProps {
  reextracting: boolean;
  approvingQuestion: boolean;
  error: ReviewApiError | null;
  onManualInsert: () => void;
  onReExtract: () => void;
  /** 单题「保存并通过此题」——把当前题标为已入库并立即落库（`status:"approved"`）。 */
  onApproveQuestion: () => void;
  /** 打开「设为共用材料」面板（10d §三）。 */
  onCreateMaterial: () => void;
}

const DataEditorActions = memo(function DataEditorActions({
  reextracting,
  approvingQuestion,
  error,
  onManualInsert,
  onReExtract,
  onApproveQuestion,
  onCreateMaterial,
}: DataEditorActionsProps) {
  const { state } = useReviewData();
  // 选中的是共用材料：题目操作条让位给材料面板。
  if (state.selectedMaterialId || state.selectedLooseImageId) return null;
  const question = state.selectedQuestionId ? state.questions[state.selectedQuestionId] : undefined;
  const adjusted = question ? state.adjustedQuestionIds.has(question.id) : false;
  // 已经入库的题不再提示"通过"，按钮改为禁用并把当前状态说出来，避免重复点击发空 PATCH。
  const alreadyApproved = question?.status === "approved";
  return (
    <div className="editor-column-actions">
      {error ? (
        <p className="editor-inline-error" role="alert" data-editor-error={error.code}>
          {error.detail}
        </p>
      ) : null}
      {/* 09c §9.1：主按钮单独一行；次级按钮一行；放不下的收进「更多」（与顶栏更多菜单同款）。 */}
      <div className="editor-action-buttons editor-action-primary">
        <button
          type="button"
          className="btn btn-small btn-primary"
          data-review-approve-question
          disabled={!question || approvingQuestion || alreadyApproved}
          title={
            alreadyApproved
              ? "本题已在题库中"
              : "把当前题目标记为已入库，并连同未保存的编辑一起落库"
          }
          onClick={onApproveQuestion}
        >
          <Check size={13} /> {approvingQuestion ? "保存中…" : "保存并通过此题"}
        </button>
      </div>
      <div className="editor-action-buttons editor-action-secondary">
        <button type="button" className="btn btn-small" data-review-manual-insert onClick={onManualInsert}>
          <FilePlus2 size={13} /> 手动补题
        </button>
        <button
          type="button"
          className={`btn btn-small${adjusted ? " btn-primary" : ""}`}
          data-review-reextract
          disabled={!question || reextracting}
          title="把当前题号框选保存后，让模型按新框重新识别这道题"
          onClick={onReExtract}
        >
          <RefreshCw size={13} /> {reextracting ? "识别中…" : "按新题框重新识别"}
        </button>
        <details className="review-more-menu editor-action-more">
          <summary className="btn btn-small">
            <MoreHorizontal size={13} /> 更多
          </summary>
          <div>
            <button
              type="button"
              data-review-create-material
              disabled={!question}
              title="把本节里共用同一段材料的几道小题设为一组（阅读材料、实验情境……）"
              onClick={(event) => {
                event.currentTarget.closest("details")?.removeAttribute("open");
                onCreateMaterial();
              }}
            >
              <Layers size={14} />
              <span>
                <strong>设为共用材料</strong>
                <small>把共用同一段材料的几道小题设为一组</small>
              </span>
            </button>
          </div>
        </details>
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// 视图侧面板（订阅 ReviewViewContext）
//
// **刻意不 memo**：它们读的就是逐帧变化的 `state`，必须每次跟着重渲染——`PageStage` 要画最新的
// 框，`CropPreview` 要按最新的 bbox 裁剪。把它们 memo 掉就退回"拖拽时预览不动"的旧 bug 了。
// ---------------------------------------------------------------------------

function ViewPageStage({
  stageRef,
  showConnectors,
}: {
  stageRef: RefObject<PageStageHandle | null>;
  showConnectors: boolean;
}) {
  const { state, dispatch } = useReviewView();
  return <PageStage state={state} dispatch={dispatch} showConnectors={showConnectors} ref={stageRef} />;
}

function ViewCropPreview() {
  const { state } = useReviewView();
  const question =
    state.selectedQuestionId && !state.selectedMaterialId && !state.selectedLooseImageId
      ? state.questions[state.selectedQuestionId]
      : undefined;
  if (!question) return null;
  const page = state.pageOrder.flatMap((id) => {
    const item = state.pages[id];
    return item ? [item] : [];
  }).find((item) => item.pageNumber === state.currentPage);
  if (!page) return null;
  const asset =
    state.boxMode === "asset" && state.selectedAssetId
      ? question.assets.find((item) => item.id === state.selectedAssetId)
      : undefined;
  const region = question.regions.find((item) => item.pageNumber === state.currentPage);
  const bbox = asset ? asset.bbox : region?.bbox;
  if (!bbox) return null;
  return (
    <section className="crop-preview-panel">
      <span className="render-preview-label">
        裁剪预览 · 第 {state.currentPage} 页{asset ? "（选中图片）" : ""}
      </span>
      {/* 用**整页图**裁当前框（而不是资产自己的缩略图）：这里要看的是"框选对不对"。 */}
      <CropPreview bbox={bbox} imageUrl={page.imageUrl} />
    </section>
  );
}

// ---------------------------------------------------------------------------
// 试卷详情（只读）
// ---------------------------------------------------------------------------

interface DocumentDetailsPanelProps {
  open: boolean;
  document: ReviewDocument;
  onClose: () => void;
}

function detailRow(label: string, value: string | number | null): { label: string; value: string } {
  return { label, value: value === null || value === "" ? "—" : String(value) };
}

function DocumentDetailsPanel({ open, document, onClose }: DocumentDetailsPanelProps) {
  const rows = [
    detailRow("文档名称", document.name),
    detailRow("文档类型", document.contentKind ? (KIND_LABELS[document.contentKind] ?? document.contentKind) : null),
    detailRow("状态", STATUS_LABELS[document.status] ?? document.status),
    detailRow("页数", document.pageCount),
    detailRow("学科", document.subject),
    detailRow("年级", document.grade),
    detailRow("年份", document.sourceYear),
    detailRow("考试类型", document.sourceExamType),
    detailRow("地区", document.sourceRegion),
    detailRow("教材", document.sourceTextbook),
    detailRow("学校", document.sourceSchool),
  ];
  // 09c §8.3：手写弹窗换成共用 Dialog（portal 到 body、锁焦点、Esc 关）；原类名 `delete-dialog` 挂在 className 上。
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="试卷详情"
      size="md"
      className="delete-dialog"
      footer={
        <button type="button" className="btn" onClick={onClose}>
          关闭
        </button>
      }
    >
      <dl className="review-doc-details">
        {rows.map((row) => (
          <div key={row.label}>
            <dt>{row.label}</dt>
            <dd>{row.value}</dd>
          </div>
        ))}
      </dl>
      {/*
        契约事实：生成契约里没有 `PATCH /documents/{id}`（`patch?: never`），改文档元信息的写路径
        本阶段不存在。这里如实说明，而不是摆一排输入框配一个不会生效的保存按钮。
      */}
      <p className="answer-import-warning">
        本阶段暂不支持修改：后端契约里还没有改文档元信息的写端点（`PATCH /documents/…`
        尚未合并）。上述信息请在导入时填写，修改能力随该端点一起落地。
      </p>
    </Dialog>
  );
}
