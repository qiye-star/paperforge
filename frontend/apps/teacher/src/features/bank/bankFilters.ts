/**
 * 题库检索状态与 URL 的互译——纯函数，零 IO（docs/rebuild/11 §1.3、Task F0 brief）。
 *
 * 检索状态整体放进 URL（`useSearchParams`），不用一堆 `useState`：刷新、前进/后退、分享链接都
 * 应该复现同一个视图，这是旧 `components/QuestionBank.tsx`（45 个 `useState`）明确要改掉的地方。
 *
 * `folderId`（教师自建/未分类文件夹）与 `smart`（按 grade/region/textbook 派生的"智能目录"）
 * 二选一——`patchBankUrl` 里设置任一个都会清掉另一个；`parseBankUrl` 遇到 URL 里同时写了两者
 * （比如手改地址栏、或前进/后退到一个旧状态）时，**保留 folderId、丢弃 smart**，以后写入者为准
 * （规格 §1.3 的 URL 形状示例）。
 */
import type { QuestionType } from "@jianti/domain";

/** 分面「未设置」桶的哨兵值——与后端 `jianti_domains/bank/search.py` 的同名常量一致。 */
export const UNSET = "__unset__";
/** 「未分类」文件夹（不是一个真实的文件夹 id）。 */
export const UNFILED = "unfiled";

export type SmartDimension = "grade" | "region" | "textbook";

export interface BankUrlState {
  q: string;
  type?: QuestionType;
  tag?: string;
  documentId?: string;
  /** uuid，或哨兵值 `UNFILED`。 */
  folderId?: string;
  /** value 可以是 `UNSET`（该维度上"未设置"的题）。 */
  smart?: { dimension: SmartDimension; value: string };
  answerStatus?: "present" | "missing";
  page: number;
  view: "list" | "tiles";
}

const QUESTION_TYPES: readonly QuestionType[] = ["single", "multiple", "fill", "answer"];
const ANSWER_STATUSES = ["present", "missing"] as const;
const VIEWS = ["list", "tiles"] as const;
const SMART_DIMENSIONS: readonly SmartDimension[] = ["grade", "region", "textbook"];

function isQuestionType(value: string): value is QuestionType {
  return (QUESTION_TYPES as readonly string[]).includes(value);
}

function isAnswerStatus(value: string): value is BankUrlState["answerStatus"] & string {
  return (ANSWER_STATUSES as readonly string[]).includes(value);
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

/** 按参数在查询串里出现的顺序，取第一个出现的 grade/region/textbook 作为 smart。 */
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

  const type = params.get("type");
  if (type !== null && isQuestionType(type)) state.type = type;

  const tag = params.get("tag");
  if (tag !== null) state.tag = tag;

  const documentId = params.get("documentId");
  if (documentId !== null) state.documentId = documentId;

  const folderId = params.get("folderId");
  if (folderId !== null) state.folderId = folderId;

  const answerStatus = params.get("answerStatus");
  if (answerStatus !== null && isAnswerStatus(answerStatus)) state.answerStatus = answerStatus;

  const view = params.get("view");
  if (view !== null && isView(view)) state.view = view;

  // folderId 与 smart 互斥：URL 里同时出现时保留 folderId，丢掉 smart。
  if (folderId === null) {
    const smart = parseSmart(params);
    if (smart) state.smart = smart;
  }

  return state;
}

export function toSearchParams(state: BankUrlState): URLSearchParams {
  const params = new URLSearchParams();

  if (state.q !== "") params.set("q", state.q);
  if (state.type !== undefined) params.set("type", state.type);
  if (state.tag !== undefined) params.set("tag", state.tag);
  if (state.documentId !== undefined) params.set("documentId", state.documentId);
  if (state.folderId !== undefined) params.set("folderId", state.folderId);
  if (state.smart !== undefined) params.set(state.smart.dimension, state.smart.value);
  if (state.answerStatus !== undefined) params.set("answerStatus", state.answerStatus);
  if (state.page !== 1) params.set("page", String(state.page));
  if (state.view !== "list") params.set("view", state.view);

  return params;
}

export function patchBankUrl(state: BankUrlState, patch: Partial<BankUrlState>): BankUrlState {
  const touchesOtherThanPageOrView = Object.keys(patch).some(
    (key) => key !== "page" && key !== "view",
  );

  const next: BankUrlState = { ...state, ...patch };

  if ("folderId" in patch) delete next.smart;
  if ("smart" in patch) delete next.folderId;

  next.page = touchesOtherThanPageOrView ? 1 : (patch.page ?? state.page);

  return next;
}
