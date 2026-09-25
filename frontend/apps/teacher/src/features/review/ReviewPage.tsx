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
 * ## 两处契约事实，都影响了这里的实现
 *
 * 1. `POST /questions/{id}/re-extract` **没有请求体**，识别什么完全由服务端已经保存的
 *    `question_regions`（或题的 `page_number`+`bbox`）决定。所以「按新题框重新识别」必须**先
 *    `PUT /questions/{id}/regions` 把框选存上去**，再调 re-extract——顺序反了识别的还是旧框。
 * 2. `PATCH /documents/{id}` **不存在**（生成契约里是 `patch?: never`），所以「试卷详情」只能
 *    只读呈现 + 明确说明本阶段不可编辑，不伪造一个不会生效的保存按钮。
 */

import { memo, useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { Dispatch, RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router";
import { ArrowLeft, Check, FilePlus2, RefreshCw, Save } from "lucide-react";

import {
  qk,
  useBindUnknownAnswer,
  useDocumentEvents,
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
import { PageStage, type PageStageHandle } from "./PageStage";
import { QuestionEditor } from "./QuestionEditor";
import { QuestionList } from "./QuestionList";
import { ReviewReadinessBanner } from "./ReviewReadinessBanner";
import { ReviewStatusBar } from "./ReviewStatusBar";
import { ReviewStateProviders, useReviewData, useReviewView } from "./reviewContexts";
import {
  defaultRegionBBox,
  initReviewState,
  reviewReducer,
  type BBox,
  type ReviewAction,
  type ReviewDocument,
  type ReviewDocumentPayload,
  type ReviewQuestion,
  type ReviewRegion,
  type ReviewSection,
  type ReviewState,
  type ReviewApiError,
} from "./reviewMachine";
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

/** 服务端 `phase` 的中文标签；未知阶段原样回显（不吞掉新值）。 */
const PHASE_LABELS: Record<string, string> = {
  queued: "排队中",
  rendering: "渲染页面",
  vision: "视觉识别",
  text: "文字层解析",
  crossvalidate: "交叉校验",
  persisting: "写入题目",
  done: "识别完成",
};

/** 作业级 `status` 的中文标签。 */
const JOB_STATUS_LABELS: Record<string, string> = {
  queued: "排队中",
  running: "识别中",
  retrying: "重试中",
  succeeded: "识别完成",
  failed: "识别失败",
  cancelled: "已取消",
};

function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * 把一条 SSE 事件（`ProgressEvent` 的 snake_case JSON，见 `jianti_adapters/queue/events.py`）
 * 变成状态条旁边的一行人话。
 *
 * **不抛异常、不改状态**：畸形事件返回空串直接忽略——实时流里的一个坏帧不该让整个审核台崩掉。
 * `snapshot` 返回空串：它由 `useDocumentEvents` 自己写进 `qk.documentProgress(id)`，这里不重复。
 */
function formatDocumentEvent(name: DocumentEventName, data: string): string {
  if (name === "snapshot") return "";
  let event: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(data);
    if (parsed && typeof parsed === "object") event = parsed as Record<string, unknown>;
  } catch {
    return "";
  }

  const phase = readString(event.phase);
  const message = readString(event.message);
  const number = readString(event.number);
  const completed = readNumber(event.completed_count);
  const total = readNumber(event.total);
  const percent = readNumber(event.percent);
  const status = readString(event.status);
  const attempt = readNumber(event.attempt);
  const failure = readString(event.last_error);

  if (name === "done") return "识别完成，正在刷新审核结果…";
  if (name === "phase") {
    const label = phase ? (PHASE_LABELS[phase] ?? phase) : "识别中";
    return percent === null ? `进度：${label}` : `进度：${label} ${percent}%`;
  }
  if (name === "question") {
    const counter = completed !== null && total !== null ? `（${completed}/${total}）` : "";
    return number ? `已识别第 ${number} 题${counter}` : `已识别新题目${counter}`;
  }
  // job：作业级事件（重试、失败、取消），教师最需要看到的是"为什么又没成"。
  const parts = [status ? (JOB_STATUS_LABELS[status] ?? `作业状态 ${status}`) : "作业状态更新"];
  if (attempt !== null && attempt > 0) parts.push(`第 ${attempt} 次尝试`);
  parts.push(failure ?? message ?? "");
  return parts.filter((part) => part.length > 0).join(" · ");
}

// ---------------------------------------------------------------------------
// 差异比较（决定「哪些字段真的脏了」——PATCH 只带脏字段）
// ---------------------------------------------------------------------------

/** 百分比坐标的浮点比较容差：服务端可能把 bbox 规整到两位小数，1e-6 足够区分。 */
function sameNumber(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-6;
}

function sameBBox(a: BBox, b: BBox): boolean {
  return (
    sameNumber(a.x, b.x) &&
    sameNumber(a.y, b.y) &&
    sameNumber(a.width, b.width) &&
    sameNumber(a.height, b.height)
  );
}

/**
 * 框选几何是否未变。
 *
 * **只比 `pageNumber` + `bbox`**，绝不比 `region.id`：本地新建的分段 id 是 `local:…`，服务端回的
 * 是 uuid，拿 id 比会让每一次重取都"看起来变了"，于是一道没动过的题也发 `PUT regions`。
 * 顺序参与比较——服务端按 `position` 回，本地也按 `position` 排（`sortRegions`），数组顺序就是
 * `position`，所以逐下标比即可。
 */
function sameRegionGeometry(
  current: readonly ReviewRegion[],
  base: readonly ReviewRegion[],
): boolean {
  if (current.length !== base.length) return false;
  for (let index = 0; index < current.length; index += 1) {
    const left = current[index];
    const right = base[index];
    if (!left || !right) return false;
    if (left.pageNumber !== right.pageNumber || !sameBBox(left.bbox, right.bbox)) return false;
  }
  return true;
}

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
  if (question.options !== base.options) body.options = question.options ?? [];
  if (question.status !== base.status) body.status = question.status;
  return body;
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
  if (!sameRegionGeometry(question.regions, base.regions)) return true;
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
  assetDeletes: string[];
  assetUpdates: { assetId: string; body: QuestionAssetPatchRequest }[];
}

function toRegionInput(region: ReviewRegion): QuestionRegionIn {
  // 不回传 `region.id`：服务端的语义是「数组顺序＝position」，整体替换后自己发号。
  return { bbox: region.bbox, pageNumber: region.pageNumber, pageId: region.pageId };
}

/** 分节三个可写字段的投影——分节基线与待发 PATCH 体都用它，字段只有这三处。 */
function sectionFields(section: ReviewSection): DocumentSectionPatchRequest {
  return { label: section.label, subject: section.subject, isQuestionSection: section.isQuestionSection };
}

/**
 * 分节当前的待发 PATCH 体：与**服务端基线**一致就返回 `null`（撤销回原值＝不再需要保存）。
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
  };
}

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
   */
  const baselineRef = useRef<Record<string, ReviewQuestion>>(state.questions);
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
  const [answerOpen, setAnswerOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [boundNumbers, setBoundNumbers] = useState<string[]>([]);
  const [bindError, setBindError] = useState<string | null>(null);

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
      options: { batch: boolean; emptyMessage?: string },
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
        const regions = sameRegionGeometry(question.regions, base.regions) ? null : question.regions;
        const assets = buildAssetOps(question, base);
        if (
          Object.keys(body).length === 0 &&
          regions === null &&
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
          assetDeletes: assets.deletes,
          assetUpdates: assets.updates,
        });
      }

      if (pending.length === 0) {
        // 传进来的题一题都没有可落库的改动 ⇒ 它们身上的脏标记已经是**陈旧的**（差异清单为空），
        // 一并收掉。否则「改了又改回去」这类回退会让「保存（1）」永远挂着，而保存又什么都不发。
        rawDispatch({ type: "CLEAR_DIRTY_FLAGS", questionIds: [...questionIds] });
        rawDispatch({
          type: "SET_SAVE_STATE",
          status: "saved",
          message: options.emptyMessage ?? "没有需要保存的改动",
        });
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
        rawDispatch({
          type: "SET_SAVE_STATE",
          status: "saved",
          message: options.emptyMessage ?? `已保存 ${pending.length} 道题`,
        });
        setEditorError(null);
        return true;
      } catch (error) {
        const apiError = toReviewApiError(error);
        rawDispatch({ type: "SET_SAVE_STATE", status: "error", message: apiError.detail });
        // 题号冲突 / 并发冲突内联在编辑器上方——它必须贴着题号输入框，才能让教师立刻改。
        if (apiError.code === "duplicate_question_number" || apiError.code === "conflict") {
          setEditorError(apiError);
        }
        return false;
      }
    },
    [rawDispatch],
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

  /** 发掉攒着的分节 PATCH。返回发出去的节数；`null`＝有失败（调用方据此中止后续入库）。 */
  const flushSections = useCallback(async (): Promise<number | null> => {
    const entries = [...pendingSectionsRef.current.entries()];
    if (entries.length === 0) return 0;
    try {
      for (const [sectionId, body] of entries) {
        await opsRef.current.patchSectionAsync({ sectionId, body });
        // 只有这次发出去的是**同一个对象**时才清账：等待期间教师又改了同一个节（pending 里换成
        // 了新对象）就保留新的，不能被这次回执顺手删掉。
        if (pendingSectionsRef.current.get(sectionId) === body) {
          pendingSectionsRef.current.delete(sectionId);
          sectionBaselineRef.current[sectionId] = body;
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
  }, [rawDispatch, syncPendingSections]);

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
    [applyDispatch, persistQuestions, rawDispatch, syncPendingSections],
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

  // ---- 键盘删除（全页唯一一个 keydown 监听）---------------------------------

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      // 模态对话框（答案导入 / 试卷详情）开着时一律放行：焦点多在对话框的控件上，这时按删除键
      // 会隔着模态把当前页的框选/资产删掉并落库。容器自己知道开没开，不靠 DOM 嗅探（见上方 ref）。
      if (dialogOpenRef.current) return;
      // 带修饰键的删除是别的意图（Shift+Delete 是剪切、Ctrl/Alt/Meta+Delete 是平台/输入法手势），
      // 不是"删掉当前框选"；已被上游 `preventDefault` 的事件也不再处理。裸 Delete/Backspace 照旧。
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
      }
      const target = event.target;
      // 输入框/多行文本/下拉/可编辑区里的删除键归浏览器——排除掉它们，否则在题干里退格会删框选。
      if (target instanceof Element && target.closest("input, textarea, select, [contenteditable]")) {
        return;
      }
      const questionId = stateRef.current.selectedQuestionId;
      if (!questionId) return;
      const before = stateRef.current;
      const next = reviewReducer(before, { type: "DELETE_SELECTED" });
      // 空操作（这一页本来就没有框 / 没选中资产）→ 不拦截按键、也不发请求。
      if (next === before) return;
      event.preventDefault();
      stateRef.current = next;
      rawDispatch({ type: "DELETE_SELECTED" });
      void persistQuestions([questionId], { batch: false, emptyMessage: "已删除" });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // 依赖里只有稳定值：state / 落库函数都从 ref 与稳定回调里取，监听器不会因为重渲染重挂。
  }, [persistQuestions, rawDispatch]);

  // ---- 顶层动作 ------------------------------------------------------------

  const saveNow = useCallback(async (): Promise<boolean> => {
    const flushed = await flushSections();
    if (flushed === null) return false;
    return persistQuestions([...stateRef.current.dirtyQuestionIds], {
      batch: false,
      emptyMessage: flushed > 0 ? "分节与题目已保存" : "没有需要保存的改动",
    });
  }, [flushSections, persistQuestions]);

  const approveNow = useCallback(async () => {
    const current = stateRef.current;
    // 有待落库的东西先保存再入库：不保存的话服务端拿旧内容跑就绪校验，回一个 review_not_ready，
    // 教师看到的是"缺页"这种驴唇不对马嘴的提示。
    if (current.dirtyQuestionIds.size > 0 || pendingSectionsRef.current.size > 0) {
      const saved = await saveNow();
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
  }, [rawDispatch, saveNow]);

  const jumpToQuestion = useCallback(
    (questionId: string) => {
      const question = stateRef.current.questions[questionId];
      if (!question) return;
      applyDispatch({ type: "SELECT_QUESTION", questionId, pageNumber: question.page });
      stageRef.current?.showPage(question.page, "smooth");
    },
    [applyDispatch],
  );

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
    // 识别漏了一题，让教师每次手敲缺号既慢又容易敲成下一个冲突号。仍用 `window.prompt`（本阶段
    // 无自建输入弹窗的预算），但**带默认值**——空串时才需要教师自己填。
    const suggestedNumber = current.sections[sectionId]?.missingNumbers[0];
    const typed = window.prompt(
      "新题的题号（与该节已有题号冲突会被服务端拒绝）",
      suggestedNumber === undefined ? "" : String(suggestedNumber),
    );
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
  }, [documentId, queryClient, rawDispatch]);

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
    if (!window.confirm(`把 ${targets.length} 道已入库题目全部移出题库？识别内容会保留。`)) return;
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
  }, [documentId, queryClient, rawDispatch]);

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
   */
  const approveSelectedQuestion = useCallback(async () => {
    const current = stateRef.current;
    const questionId = current.selectedQuestionId;
    const question = questionId ? current.questions[questionId] : undefined;
    if (!questionId || !question) return;
    if (question.status === "approved") {
      rawDispatch({ type: "SET_SAVE_STATE", status: "saved", message: "本题已在题库中" });
      return;
    }
    setApprovingQuestion(true);
    try {
      applyDispatch({
        type: "PATCH_QUESTION_FIELD",
        questionId,
        field: "status",
        value: "approved",
      });
      await persistQuestions([questionId], { batch: false, emptyMessage: "已通过此题" });
    } finally {
      setApprovingQuestion(false);
    }
  }, [applyDispatch, persistQuestions, rawDispatch]);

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
    if (!window.confirm(`把当前 ${targets.length} 道尚未入库的题目全部标记为已入库？`)) return;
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
  }, [documentId, queryClient, rawDispatch]);

  const deleteDocumentNow = useCallback(    async (mode: DeleteDocumentMode) => {
      const message =
        mode === "with_questions"
          ? "删除这份试卷，并连同它识别出的题目一起删除？已入库的题目也会受影响，且不可恢复。"
          : "删除这份试卷的原始文件与页面图？题库里已入库的题目会保留。";
      if (!window.confirm(message)) return;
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
    [navigate, rawDispatch],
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
            <div>
              <strong>{state.document.name}</strong>
              <span>
                审核工作台 · 第 {state.currentPage} 页 / 共 {state.pageOrder.length} 页 ·{" "}
                {state.questionOrder.length} 题
              </span>
            </div>
          </div>

          <DataProgress approved={approvedCount} />

          <DataSaveControls
            pendingSectionCount={pendingSectionCount}
            approving={approving}
            onSave={saveNow}
            onApprove={approveNow}
          />
        </header>

        <div className="review-status-row no-print">
          <DataStatusBar
            busy={busy}
            unapprovedCount={unapprovedCount}
            onImportAnswers={openImport}
            onOpenDocumentDetails={openDetails}
            onRemoveAllFromBank={removeAllFromBank}
            onApproveAll={approveAll}
            onDeleteDocument={deleteDocumentNow}
          />
          {sseNotice ? (
            <p className="review-sse-notice" data-sse-notice role="status">
              {sseNotice}
            </p>
          ) : null}
          <DataBulkNotice />
        </div>

        <DataReadinessBanner documentId={documentId} onJumpToQuestion={jumpToQuestion} />

        <div className="review-body">
          <DataQuestionList />
          <ViewPageStage stageRef={stageRef} />
          <div className="editor-column no-print">
            <DataEditorActions
              reextracting={reextractingId !== null}
              approvingQuestion={approvingQuestion}
              error={editorError}
              onManualInsert={manualInsert}
              onReExtract={reExtractSelected}
              onApproveQuestion={approveSelectedQuestion}
            />
            <DataQuestionEditor onTagsSettled={settleQuestionTags} />
            <DataAssetGallery />
            <ViewCropPreview />
            <DataDiffPanel />
          </div>
        </div>

        {detailsOpen ? (
          <DocumentDetailsPanel document={state.document} onClose={closeDetails} />
        ) : null}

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
  return (
    <div className="header-actions review-save-controls">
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
        onClick={onSave}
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

interface DataStatusBarProps {
  busy: boolean;
  /** 还没入库的题数——批量「全部标记为已入库」的文案与禁用态。 */
  unapprovedCount: number;
  onImportAnswers: () => void;
  onOpenDocumentDetails: () => void;
  onRemoveAllFromBank: () => void;
  onApproveAll: () => void;
  onDeleteDocument: (mode: DeleteDocumentMode) => void;
}

const DataStatusBar = memo(function DataStatusBar({
  busy,
  unapprovedCount,
  onImportAnswers,
  onOpenDocumentDetails,
  onRemoveAllFromBank,
  onApproveAll,
  onDeleteDocument,
}: DataStatusBarProps) {
  const { state, dispatch } = useReviewData();
  return (
    <ReviewStatusBar
      document={state.document}
      stats={state.stats}
      zoom={state.zoom}
      dispatch={dispatch}
      onImportAnswers={onImportAnswers}
      onOpenDocumentDetails={onOpenDocumentDetails}
      onRemoveAllFromBank={onRemoveAllFromBank}
      onApproveAll={onApproveAll}
      onDeleteDocument={onDeleteDocument}
      busy={busy}
      unapprovedCount={unapprovedCount}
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
}: {
  documentId: string;
  onJumpToQuestion: (questionId: string) => void;
}) {
  const { state } = useReviewData();
  if (!state.lastApiError) return null;
  return (
    <ReviewReadinessBanner
      error={state.lastApiError}
      documentId={documentId}
      onJumpToQuestion={onJumpToQuestion}
    />
  );
});

const DataQuestionList = memo(function DataQuestionList() {
  const { state, dispatch } = useReviewData();
  return <QuestionList state={state} dispatch={dispatch} />;
});

const DataQuestionEditor = memo(function DataQuestionEditor({
  onTagsSettled,
}: {
  onTagsSettled: (questionId: string) => void;
}) {
  const { state, dispatch } = useReviewData();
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

const DataAssetGallery = memo(function DataAssetGallery() {
  const { state, dispatch } = useReviewData();
  const question = state.selectedQuestionId ? state.questions[state.selectedQuestionId] : undefined;
  if (!question) return null;
  return (
    <AssetGallery
      question={question}
      selectedAssetId={state.selectedAssetId}
      dispatch={dispatch}
    />
  );
});

const DataDiffPanel = memo(function DataDiffPanel() {
  const { state, dispatch } = useReviewData();
  const question = state.selectedQuestionId ? state.questions[state.selectedQuestionId] : undefined;
  if (!question) return null;
  // 没有任何差异行就不占版面（DiffPanel 自己也会渲染空态，但那是它渲染之后才知道的）。
  if (question.fieldDiffs.length === 0) return null;
  return <DiffPanel question={question} dispatch={dispatch} />;
});

interface DataEditorActionsProps {
  reextracting: boolean;
  approvingQuestion: boolean;
  error: ReviewApiError | null;
  onManualInsert: () => void;
  onReExtract: () => void;
  /** 单题「保存并通过此题」——把当前题标为已入库并立即落库（`status:"approved"`）。 */
  onApproveQuestion: () => void;
}

const DataEditorActions = memo(function DataEditorActions({
  reextracting,
  approvingQuestion,
  error,
  onManualInsert,
  onReExtract,
  onApproveQuestion,
}: DataEditorActionsProps) {
  const { state } = useReviewData();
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
      <div className="editor-action-buttons">
        <button type="button" className="btn btn-small" data-review-manual-insert onClick={onManualInsert}>
          <FilePlus2 size={13} /> 手动补题
        </button>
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

function ViewPageStage({ stageRef }: { stageRef: RefObject<PageStageHandle | null> }) {
  const { state, dispatch } = useReviewView();
  return <PageStage state={state} dispatch={dispatch} ref={stageRef} />;
}

function ViewCropPreview() {
  const { state } = useReviewView();
  const question = state.selectedQuestionId ? state.questions[state.selectedQuestionId] : undefined;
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
  document: ReviewDocument;
  onClose: () => void;
}

function detailRow(label: string, value: string | number | null): { label: string; value: string } {
  return { label, value: value === null || value === "" ? "—" : String(value) };
}

function DocumentDetailsPanel({ document, onClose }: DocumentDetailsPanelProps) {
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
  return (
    <div className="delete-dialog-backdrop">
      <div className="delete-dialog" role="dialog" aria-modal="true" aria-label="试卷详情">
        <button type="button" className="dialog-close" onClick={onClose} aria-label="关闭">
          ×
        </button>
        <h2>试卷详情</h2>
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
        <div className="answer-import-actions">
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
