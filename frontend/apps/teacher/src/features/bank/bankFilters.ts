/**
 * 题库检索状态与 URL 的互译——纯函数，零 IO（docs/rebuild/11 §1.3、Task F0 brief）。
 *
 * 检索状态整体放进 URL（`useSearchParams`），不用一堆 `useState`：刷新、前进/后退、分享链接都
 * 应该复现同一个视图，这是旧 `components/QuestionBank.tsx`（45 个 `useState`）明确要改掉的地方。
 *
 * `folderId`（教师自建/未分类文件夹）与 `smart`（按 grade/region/textbook 派生的"智能目录"，09c 起只剩 region/textbook）
 * 二选一——`patchBankUrl` 里设置任一个都会清掉另一个；`parseBankUrl` 遇到 URL 里同时写了两者
 * （比如手改地址栏、或前进/后退到一个旧状态）时，**保留 folderId、丢弃 smart**，以后写入者为准
 * （规格 §1.3 的 URL 形状示例）。
 *
 * 09c §7.5：grade 从 smart 里拿出来，与 folderId / smart 都能组合（后端按「且」处理）；旧的 `?grade=` URL 照样认。
 * `edit`（正在编辑的题 id，09c §7.9）只进 URL、不进请求，改它不重置页码。
 *
 * `toBankFilters` 把 URL 状态 + 外壳的教学范围译成 `GET /bank/overview` 的类型化参数（R4/R5）——
 * 它的结果直接进 `qk.bankOverview(filters)`，query key 因此由 URL 派生（规格 §1.3）。
 */
import type { BankFilters } from "@jianti/api-client";
import type { EducationStage, QuestionType } from "@jianti/domain";

/** 分面「未设置」桶的哨兵值——与后端 `jianti_domains/bank/search.py` 的同名常量一致。 */
export const UNSET = "__unset__";
/** 「未分类」文件夹（不是一个真实的文件夹 id）。 */
export const UNFILED = "unfiled";

export type SmartDimension = "region" | "textbook";

/** 题库范围（14 D4，URL `scope` 参数，缺省 = 全部）：我的 / 校本 / 公共；`GET /bank/overview` 的 `scope` 同名同值。 */
export type BankRange = "mine" | "school" | "public";
const RANGES: readonly BankRange[] = ["mine", "school", "public"];

export interface BankUrlState {
  /** 题库范围；`undefined` = 全部（默认，不写进地址栏也不进请求）。 */
  scope?: BankRange;
  q: string;
  type?: QuestionType;
  tag?: string;
  documentId?: string;
  /** uuid，或哨兵值 `UNFILED`。 */
  folderId?: string;
  /** value 可以是 `UNSET`（该维度上"未设置"的题）。 */
  smart?: { dimension: SmartDimension; value: string };
  /** 年级筛选（独立于 folderId / smart）；可以是 `UNSET`。 */
  grade?: string;
  answerStatus?: "present" | "missing";
  page: number;
  view: "list" | "tiles";
  /** 正在编辑的题目 id（编辑面板，T11）。 */
  edit?: string;
}

const QUESTION_TYPES: readonly QuestionType[] = ["single", "multiple", "fill", "answer"];
const ANSWER_STATUSES = ["present", "missing"] as const;
const VIEWS = ["list", "tiles"] as const;
const SMART_DIMENSIONS: readonly SmartDimension[] = ["region", "textbook"];

function isQuestionType(value: string): value is QuestionType {
  return (QUESTION_TYPES as readonly string[]).includes(value);
}

function isAnswerStatus(value: string): value is BankUrlState["answerStatus"] & string {
  return (ANSWER_STATUSES as readonly string[]).includes(value);
}

function isRange(value: string): value is BankRange {
  return (RANGES as readonly string[]).includes(value);
}

function isView(value: string): value is BankUrlState["view"] {
  return (VIEWS as readonly string[]).includes(value);
}

/** 非正整数、非整数、非数字一律落回 1。 */
function parsePage(raw: string | null): number {
  if (raw === null) return 1;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) return 1;
  return value;
}

/** 按参数在查询串里出现的顺序，取第一个出现的 region/textbook 作为 smart。 */
function parseSmart(params: URLSearchParams): BankUrlState["smart"] {
  for (const [key, value] of params.entries()) {
    if ((SMART_DIMENSIONS as readonly string[]).includes(key)) {
      return { dimension: key as SmartDimension, value };
    }
  }
  return undefined;
}

export function parseBankUrl(params: URLSearchParams): BankUrlState {
  const state: BankUrlState = {
    q: params.get("q") ?? "",
    page: parsePage(params.get("page")),
    view: "list",
  };

  const scope = params.get("scope");
  if (scope !== null && isRange(scope)) state.scope = scope; // `all`、乱写的值都当默认

  const type = params.get("type");
  if (type !== null && isQuestionType(type)) state.type = type;

  const tag = params.get("tag");
  if (tag !== null) state.tag = tag;

  const documentId = params.get("documentId");
  if (documentId !== null) state.documentId = documentId;

  const folderId = params.get("folderId");
  if (folderId !== null) state.folderId = folderId;

  const grade = params.get("grade");
  if (grade) state.grade = grade; // 空的 `grade=` 当没写

  const answerStatus = params.get("answerStatus");
  if (answerStatus !== null && isAnswerStatus(answerStatus)) state.answerStatus = answerStatus;

  const view = params.get("view");
  if (view !== null && isView(view)) state.view = view;

  // folderId 与 smart 互斥：URL 里同时出现时保留 folderId，丢掉 smart。
  if (folderId === null) {
    const smart = parseSmart(params);
    if (smart) state.smart = smart;
  }

  const edit = params.get("edit");
  if (edit !== null) state.edit = edit;

  return state;
}

export function toSearchParams(state: BankUrlState): URLSearchParams {
  const params = new URLSearchParams();

  if (state.scope !== undefined) params.set("scope", state.scope);
  if (state.q !== "") params.set("q", state.q);
  if (state.type !== undefined) params.set("type", state.type);
  if (state.tag !== undefined) params.set("tag", state.tag);
  if (state.documentId !== undefined) params.set("documentId", state.documentId);
  if (state.folderId !== undefined) params.set("folderId", state.folderId);
  if (state.smart !== undefined) params.set(state.smart.dimension, state.smart.value);
  if (state.grade !== undefined) params.set("grade", state.grade);
  if (state.answerStatus !== undefined) params.set("answerStatus", state.answerStatus);
  if (state.page !== 1) params.set("page", String(state.page));
  if (state.view !== "list") params.set("view", state.view);
  if (state.edit !== undefined) params.set("edit", state.edit);

  return params;
}

export function patchBankUrl(state: BankUrlState, patch: Partial<BankUrlState>): BankUrlState {
  const touchesOtherThanPageOrView = Object.keys(patch).some(
    (key) => key !== "page" && key !== "view" && key !== "edit",
  );

  const next: BankUrlState = { ...state, ...patch };

  if ("folderId" in patch) delete next.smart;
  if ("smart" in patch) delete next.folderId;

  next.page = touchesOtherThanPageOrView ? 1 : (patch.page ?? state.page);

  return next;
}

/** 列表为空时 `QuestionGrid` 说哪一句。 */
export type BankEmptyReason = "folder" | "unfiled" | "filtered" | "mine" | "school" | "public";

/**
 * 有任一检索条件（关键词 / 题型 / 标签 / 来源 / 答案 / 年级 / 智能目录）→ `filtered`（「没有符合条件的题目」），哪怕同时
 * 在文件夹里——空是条件筛出来的，不是文件夹空；否则在自建文件夹里 → `folder`、在「未分类」→ `unfiled`；什么都没选
 * 也是 `filtered`（查询仍按教学范围过滤）。看的是 URL 里已提交的条件（`q` 是防抖后的），与这次结果对应。
 */
export function bankEmptyReason(state: BankUrlState): BankEmptyReason {
  const filtered = Boolean(
    state.q.trim() ||
      state.type ||
      state.tag ||
      state.documentId ||
      state.answerStatus ||
      state.grade ||
      state.smart?.value,
  );
  if (filtered) return "filtered";
  if (state.folderId) return state.folderId === UNFILED ? "unfiled" : "folder";
  // 没有任何条件、也不在文件夹里：按范围说话（我的 / 校本 / 公共各一句），全部范围沿用「没有符合条件的题目」。
  return state.scope ?? "filtered";
}

/** 题库每页卡片数——后端 `pageSize` 的默认值（上限 100），显式带上让 query key 不依赖服务端缺省。 */
export const BANK_PAGE_SIZE = 30;

/** 外壳的教学范围（`useEducationScope()` 的学科 + 学段）。 */
export interface BankScope {
  subject: string;
  stage: EducationStage;
}

/**
 * URL 状态 → `GET /bank/overview` 的查询参数。
 *
 * - `parseBankUrl` 把空串的 `tag`/`documentId`/`folderId`（以及空的智能目录取值）也当"已设置"
 *   原样保留（地址栏里写了 `tag=` 就是写了）；这里建请求时一律当**没设置**——空串筛不出任何东西，
 *   只会让同一个视图多出一个缓存条目。
 * - `q` 去掉首尾空白再进请求：输入框本身不 trim（否则打到一半的空格会被吃掉），缓存键按 trim 后的值。
 * - `smart` 按维度落到 `region`/`textbook` 之一；`grade` 独立（与 folderId / smart 并列）；`UNSET` 哨兵原样透传给服务端。
 * - `folderId` 原样透传（含 `UNFILED`）；与 `smart` 互斥已经由 `parseBankUrl`/`patchBankUrl` 保证。
 * - `view`、`edit` 是纯展示，不进请求。
 */
export function toBankFilters(state: BankUrlState, scope: BankScope): BankFilters {
  const filters: BankFilters = {
    subject: scope.subject,
    stage: scope.stage,
    page: state.page,
    pageSize: BANK_PAGE_SIZE,
  };

  const q = state.q.trim();
  if (q) filters.q = q;
  if (state.scope) filters.scope = state.scope;
  if (state.type) filters.type = state.type;
  if (state.tag) filters.tag = state.tag;
  if (state.documentId) filters.documentId = state.documentId;
  if (state.folderId) filters.folderId = state.folderId;
  else if (state.smart?.value) filters[state.smart.dimension] = state.smart.value;
  if (state.grade) filters.grade = state.grade;
  if (state.answerStatus) filters.answerStatus = state.answerStatus;

  return filters;
}

/** 检索栏「清除 N 项」的 N：关键词（trim 后非空）、题型、知识点、来源、答案、年级各算 1。 */
export function activeFilterCount(state: BankUrlState): number {
  return (
    Number(Boolean(state.q.trim())) +
    Number(Boolean(state.type)) +
    Number(Boolean(state.tag)) +
    Number(Boolean(state.documentId)) +
    Number(Boolean(state.answerStatus)) +
    Number(Boolean(state.grade))
  );
}
